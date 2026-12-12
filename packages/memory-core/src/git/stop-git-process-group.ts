import { execFile } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { GitTreeStopError, type GitTreeStopper } from "./stop-git-tree"

const processTable = promisify(execFile)
const PROCESS_TABLE_TIMEOUT_MS = 1_000
const REAP_WAIT_MS = 2_000
const SAMPLE_INTERVAL_MS = 25

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean | Error {
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ESRCH") return false
      // Darwin excludes zombies from killpg. EPERM can mean only zombies remain, or a live member cannot be signalled.
      if (process.platform === "darwin" && error.code === "EPERM") return error
    }
    throw error
  }
}

async function waitForGroupExit(pid: number, deadline: number): Promise<{ idle: boolean; sampleError?: unknown }> {
  let sampleError: unknown
  for (;;) {
    const probe = signalGroup(pid, 0)
    if (probe === false) return { idle: true }
    if (probe instanceof Error) sampleError ??= probe
    // An orphaned zombie can keep the group ID present until its reaper runs, but it cannot write.
    // Sample even when the wait reaches its deadline; the final query has its own timeout.
    try {
      const { stdout } = await processTable("ps", ["-A", "-o", "pgid=", "-o", "stat="], {
        timeout: PROCESS_TABLE_TIMEOUT_MS,
      })
      const live = stdout.split("\n").some((line) => {
        const [group, state] = line.trim().split(/\s+/u)
        return Number(group) === pid && state !== undefined && !state.startsWith("Z")
      })
      if (!live) return { idle: true }
    } catch (error) {
      sampleError = error
    }
    const remaining = deadline - performance.now()
    if (remaining <= 0) return { idle: false, sampleError }
    await delay(Math.min(remaining, SAMPLE_INTERVAL_MS))
  }
}

/** Only used with a Git child spawned in its own POSIX process group. */
export const stopGitProcessGroup: GitTreeStopper = async (child, graceMs) => {
  const pid = child.pid
  if (pid === undefined) return
  const term = signalGroup(pid, "SIGTERM")
  if (term === false) return
  if ((await waitForGroupExit(pid, performance.now() + graceMs)).idle) return
  const kill = signalGroup(pid, "SIGKILL")
  if (kill === false) return
  const stopped = await waitForGroupExit(pid, performance.now() + REAP_WAIT_MS)
  if (!stopped.idle) {
    throw new GitTreeStopError(`git process group ${pid} did not prove idle after SIGKILL`, {
      cause:
        stopped.sampleError ?? (kill instanceof Error ? kill : undefined) ?? (term instanceof Error ? term : undefined),
    })
  }
}
