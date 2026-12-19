import { windowsTreeKillArgsAsync } from "../../memory-core/src/concurrency/windows-process-tree.mjs"
import { holdProcess, type HeldProcess } from "./process-sweep/win32-process-handle"

/**
 * taskkill arguments that end `pid` and its creation-time-checked descendants by explicit /PID (#11006). Windows never
 * rewrites ParentProcessId, so a bare `/T` also ends an older unrelated process naming a recycled parent PID. Empty
 * means nothing may be signalled (the PID is gone, protected, or an ancestor of this process). Without /F, taskkill
 * asks each process to close instead of forcing it. The process listing runs without blocking the event loop.
 */
export async function windowsTaskkillArgs(
  pid: number,
  force: boolean,
  identities = new Map<number, bigint>(),
  signal?: AbortSignal,
  root?: HeldProcess,
): Promise<string[]> {
  // A held root keeps its descendants authorized after it exits: they must be created within its lifetime.
  const args = await windowsTreeKillArgsAsync(pid, process.pid, root?.creationTicks, {
    identities,
    get rootExitedAt() {
      return root?.exitTicks() ?? undefined
    },
    signal,
  })
  // The shared planner falls back to recursive termination when enumeration fails.
  // These callers cannot establish descendant ownership without the process table.
  if (args.includes("/T")) return []
  return force ? args : args.filter((arg) => arg !== "/F")
}

export interface SignalWindowsTreeOptions {
  /** Receives the identity of every process the census authorized, for a later forced pass. */
  readonly observed?: Map<number, bigint>
  /** Descendants recorded by an earlier pass: each still running with the same identity is forced even once the root is gone. */
  readonly preserved?: ReadonlyMap<number, bigint>
}

// CIM reports microseconds, GetProcessTimes reports 100 ns ticks.
function sameCreation(handle: HeldProcess, ticks: bigint): boolean {
  const delta = handle.creationTicks - ticks
  return delta >= -10n && delta <= 10n
}

export async function signalWindowsTree(
  pid: number,
  force: boolean,
  dispatch: (args: string[]) => Promise<void>,
  expected: bigint | HeldProcess | (() => boolean),
  signal?: AbortSignal,
  options: SignalWindowsTreeOptions = {},
): Promise<boolean> {
  const identities = new Map<number, bigint>()
  const censusArgs = await windowsTaskkillArgs(
    pid,
    force,
    identities,
    signal,
    typeof expected === "object" ? expected : undefined,
  )
  signal?.throwIfAborted()
  const held: HeldProcess[] = []
  try {
    const verified = new Map<number, bigint>()
    if (censusArgs.length && !(typeof expected === "bigint" && identities.get(pid) !== expected)) {
      for (const [target, ticks] of identities) {
        const handle = await holdProcess(target)
        if (!handle && (target === pid || typeof expected !== "object")) return false
        if (!handle) continue
        held.push(handle)
        if (target === pid && typeof expected === "object" && handle.creationTicks !== expected.creationTicks) break
        if (!sameCreation(handle, ticks)) {
          if (target === pid || typeof expected !== "object") return false
          continue
        }
        if (handle.exitTicks() !== null) {
          if (typeof expected !== "object") return false
          continue
        }
        verified.set(target, ticks)
      }
    }
    if (force) {
      for (const [target, ticks] of options.preserved ?? []) {
        if (target === pid || verified.has(target)) continue
        const handle = await holdProcess(target)
        if (!handle) continue
        held.push(handle)
        if (sameCreation(handle, ticks) && handle.exitTicks() === null) verified.set(target, ticks)
      }
    }
    if (!verified.size) return false
    signal?.throwIfAborted()
    if (typeof expected === "function" && !expected()) return false
    const args = force ? ["/F"] : []
    for (const [target, ticks] of verified) {
      args.push("/PID", String(target))
      if (target !== pid) options.observed?.set(target, ticks)
    }
    await dispatch(args)
    return true
  } finally {
    for (const handle of held) handle.release()
  }
}
