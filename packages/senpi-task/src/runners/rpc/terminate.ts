import type { ChildProcess } from "node:child_process"

import type { TerminateOptions } from "../types"
import {
  endWindowsDescendant,
  hasRunningGroupMember,
  readProcessGroupMembers,
  readProcessStartIdentity,
  readProcessStartTime,
} from "../../platform/native-process"
import { captureParkTree } from "./park-descendants"

const DEFAULT_SIGKILL_DELAY_MS = 5_000
const PROCESS_EXIT_OBSERVATION_TIMEOUT_MS = 2_000
const PROCESS_EXIT_OBSERVATION_INTERVAL_MS = 10
const spawnedRoots = new WeakMap<ChildProcess, bigint>()

/** The child's process group still runs, and none of its members could be identified, so they were not signalled. */
export class RpcGroupUnconfirmedError extends Error {
  override readonly name = "RpcGroupUnconfirmedError"
  constructor(group: number) {
    super(`RPC child teardown unconfirmed: process group ${group} still runs members that were never identified`)
  }
}

export function rememberRpcRoot(child: ChildProcess): void {
  if (child.pid === undefined) return
  const born = readProcessStartTime(child.pid)
  if (born !== null) spawnedRoots.set(child, born)
}

/**
 * THE definition of RPC child termination (single-writer rule): terminate the
 * owned process tree, escalating after the delay on POSIX. This is the ONLY
 * module allowed to send process signals for an RPC child.
 */
export async function terminateRpcChild(child: ChildProcess, options?: TerminateOptions): Promise<void> {
  const pid = child.pid
  if (pid === undefined) {
    return
  }
  if (process.platform === "win32") {
    await terminateWindowsProcessTree(child, options)
    return
  }
  await terminatePosixProcessGroup(child, pid, options?.sigkillDelayMs ?? DEFAULT_SIGKILL_DELAY_MS)
}

const knownRootStarts = new WeakMap<ChildProcess, string>()
// Who was in the root's group when it exited: the only proof left afterwards that the group is still that one.
const membersAtExit = new WeakMap<ChildProcess, Map<number, bigint>>()

export function rememberRpcChildRootStart(child: ChildProcess): void {
  const pid = child.pid
  const start = pid === undefined ? null : readProcessStartIdentity(pid)
  if (pid === undefined || start === null) return
  knownRootStarts.set(child, start)
  if (process.platform !== "win32") child.once("exit", () => membersAtExit.set(child, readProcessGroupMembers(pid)))
}

async function terminatePosixProcessGroup(child: ChildProcess, pid: number, delay: number): Promise<void> {
  const rootGone = hasExited(child)
  if (!processGroupExists(pid)) {
    if (!rootGone) await terminateDirectChild(child, delay)
    return
  }
  if (!rootGone) {
    const captured = knownRootStarts.get(child)
    const actual = readProcessStartIdentity(pid)
    if (captured === undefined) {
      if (actual === null) return terminateDirectChild(child, delay)
      knownRootStarts.set(child, actual)
    } else if (actual !== null && actual !== captured) return
  }
  // Until its exit is reported the root is ours, and so is its group.
  const identified = new Map(rootGone ? membersAtExit.get(child) : readProcessGroupMembers(pid))
  if (identified.size === 0) {
    if (!rootGone) await terminateDirectChild(child, delay)
    return
  }
  const exited = rootGone ? undefined : childExit(child)
  signalGroupMembers(pid, identified, "SIGTERM")
  if (exited === undefined) await waitForCondition(() => processGroupExists(pid), delay)
  else await waitForExitOrDelay(exited, delay)
  const deadline = performance.now() + PROCESS_EXIT_OBSERVATION_TIMEOUT_MS
  if (processGroupExists(pid)) {
    if (!signalGroupMembers(pid, identified, "SIGKILL") && hasRunningGroupMember(pid)) {
      throw new RpcGroupUnconfirmedError(pid)
    }
    await waitForCondition(() => processGroupExists(pid), PROCESS_EXIT_OBSERVATION_TIMEOUT_MS)
  }
  // A root the kernel cannot end yet sends no exit event: one window covers the group and the event.
  if (exited !== undefined) await waitForExitOrDelay(exited, remainingObservation(deadline))
}

async function terminateDirectChild(child: ChildProcess, delay: number): Promise<void> {
  if (hasExited(child)) {
    return
  }
  const exited = childExit(child)
  child.kill("SIGTERM")
  await waitForExitOrDelay(exited, delay)
  if (!hasExited(child)) {
    child.kill("SIGKILL")
    await waitForCondition(() => !hasExited(child), PROCESS_EXIT_OBSERVATION_TIMEOUT_MS)
    return
  }
  await exited
}

async function waitForCondition(condition: () => boolean, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout
  while (condition() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, PROCESS_EXIT_OBSERVATION_INTERVAL_MS))
  }
}

async function waitForExitOrDelay(exited: Promise<void>, delay: number): Promise<void> {
  let escalation: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      escalation = setTimeout(resolve, delay)
      escalation.unref?.()
    }),
  ])
  if (escalation) {
    clearTimeout(escalation)
  }
}

// Forced termination can interrupt an owner between a
// transcript append and unlock. An abort ACK only ends the turn. EOF lets
// the stdio RPC host dispose its session before it exits (#16856).
export async function terminateWindowsProcessTree(
  child: ChildProcess,
  options?: TerminateOptions,
  readParents?: () => Map<number, number> | null,
  forceRoot: (root: ChildProcess) => void = stopPinnedRoot,
  captureTree: typeof captureParkTree = captureParkTree,
): Promise<void> {
  const pid = child.pid
  if (pid === undefined || hasExited(child)) {
    return
  }
  const deadline = performance.now() + 2 * PROCESS_EXIT_OBSERVATION_TIMEOUT_MS
  const exited = childExit(child)
  let observationMs = PROCESS_EXIT_OBSERVATION_TIMEOUT_MS
  const input = options?.park ? child.stdin : null
  const writable = input?.writable && !input.destroyed && !input.writableEnded
  const tree = captureTree(pid, readParents, spawnedRoots.get(child) ?? null)
  const rootExited = () => hasExited(child) || tree?.hasExited() === true
  try {
    if (writable) {
      // Spend half the existing observation window, not an extra timeout.
      const grace = observationMs / 2
      // A missing snapshot prevents signalling descendants, not closing our own pipe.
      if (finishInput(input)) {
        observationMs -= grace
        await waitForExitOrDelay(exited, grace)
      }
    }
    if (!rootExited()) {
      if (tree?.census) {
        forceRoot(child)
        await waitForExitOrDelay(exited, observationMs)
      }
      if (!rootExited()) {
        child.kill("SIGKILL")
        await waitForExitOrDelay(exited, remainingObservation(deadline))
      }
    }
  } finally {
    try {
      if (tree && rootExited()) await reapOwnedDescendants(tree.survivors(), deadline)
    } finally {
      tree?.close()
    }
  }
}

function stopPinnedRoot(child: ChildProcess): void {
  const born = spawnedRoots.get(child)
  if (child.pid !== undefined && born !== undefined) endWindowsDescendant(child.pid, born)
}

function remainingObservation(deadline: number): number {
  return Math.max(0, Math.min(PROCESS_EXIT_OBSERVATION_TIMEOUT_MS, deadline - performance.now()))
}

async function reapOwnedDescendants(owned: [number, bigint][], deadline: number): Promise<void> {
  for (const [pid, born] of owned) {
    if (process.platform === "win32") endWindowsDescendant(pid, born)
    else if (readProcessStartTime(pid) === born) {
      try {
        process.kill(pid, "SIGKILL")
      } catch (error) {
        if (!isNoSuchProcess(error)) throw error
      }
    }
  }
  if (!owned.length) return
  const alive = () => owned.some(([pid, born]) => readProcessStartTime(pid) === born)
  await waitForCondition(alive, remainingObservation(deadline))
  if (alive()) throw new Error("An owned RPC descendant survived root exit")
}

function finishInput(input: NonNullable<ChildProcess["stdin"]>): boolean {
  try {
    input.end()
    return true
  } catch {
    // The pipe may have closed between the writable check and end().
    return false
  }
}

function childExit(child: ChildProcess): Promise<void> {
  if (hasExited(child)) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    child.once("exit", () => resolve())
  })
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return !isGroupEnded(error)
  }
}

// A group id is not reused while the group has members, so one identified member that is still there proves the
// group, and with it everyone now in it. Without one nothing is signalled.
function signalGroupMembers(group: number, identified: Map<number, bigint>, signal: NodeJS.Signals): boolean {
  const current = readProcessGroupMembers(group)
  if (![...identified].some(([pid, born]) => current.get(pid) === born)) return false
  for (const [pid, born] of current) {
    identified.set(pid, born)
    try {
      process.kill(pid, signal)
    } catch (error) {
      if (!isGroupEnded(error)) throw error
    }
  }
  return true
}

// macOS answers EPERM, not success as Linux does, for a group in which only ended processes are left that
// their parent has not collected yet: no member can take a signal any more.
function isGroupEnded(error: unknown): boolean {
  return (
    isNoSuchProcess(error) ||
    (process.platform === "darwin" && error instanceof Error && "code" in error && error.code === "EPERM")
  )
}

function isNoSuchProcess(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ESRCH"
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}
