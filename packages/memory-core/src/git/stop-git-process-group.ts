import { execFile } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { GitTreeStopError, type GitTreeStopper } from "./stop-git-tree"

const processTable = promisify(execFile)
const PROCESS_TABLE_TIMEOUT_MS = 1_000
const REAP_WAIT_MS = 2_000
const SAMPLE_INTERVAL_MS = 25

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false
    throw error
  }
}

async function waitForGroupExit(pid: number, deadline: number): Promise<boolean> {
  for (;;) {
    if (!signalGroup(pid, 0)) return true
    if (performance.now() >= deadline) return false
    // An orphaned zombie can keep the group ID present until its reaper runs, but it cannot write.
    const { stdout } = await processTable("ps", ["-A", "-o", "pgid=", "-o", "stat="], {
      timeout: PROCESS_TABLE_TIMEOUT_MS,
    })
    const live = stdout.split("\n").some((line) => {
      const [group, state] = line.trim().split(/\s+/u)
      return Number(group) === pid && state !== undefined && !state.startsWith("Z")
    })
    if (!live) return true
    const remaining = deadline - performance.now()
    if (remaining <= 0) return false
    await delay(Math.min(remaining, SAMPLE_INTERVAL_MS))
  }
}

/** Only used with a Git child spawned in its own POSIX process group. */
export const stopGitProcessGroup: GitTreeStopper = async (child, graceMs) => {
  const pid = child.pid
  if (pid === undefined) return
  if (!signalGroup(pid, "SIGTERM")) return
  if (await waitForGroupExit(pid, performance.now() + graceMs)) return
  if (!signalGroup(pid, "SIGKILL")) return
  if (!(await waitForGroupExit(pid, performance.now() + REAP_WAIT_MS))) {
    throw new GitTreeStopError(`git process group ${pid} still running after SIGKILL`)
  }
}
