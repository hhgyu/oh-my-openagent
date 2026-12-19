import { spawn, spawnSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"

import { withTelemetryOptOut } from "./telemetry-opt-out-env.mjs"

// Spawn options for a QA driver's senpi run that must be killable as a whole tree.
//
// POSIX runs lead their own process group, so the driver can signal the whole tree at once. On win32
// `detached` means DETACHED_PROCESS: the senpi launcher starts with no console at all, so its node and
// bun children each allocate a fresh, visible console window that takes the desktop focus. There the
// run stays attached and hidden (it inherits the driver's console) and the tree is taken with
// taskkill /T instead of a process-group signal. `posixDetached: false` keeps a POSIX run in the
// driver's own group for a caller whose cleanup decides that itself.
export function senpiRunSpawnOptions(platform = process.platform, posixDetached = true) {
  return { detached: platform !== "win32" && posixDetached, windowsHide: true }
}

// pkill does not exist on win32, so a killed senpi launcher there would leave its node and bun
// children running; taskkill /T takes the whole tree.
export function senpiTreeKill(pid, platform = process.platform) {
  return platform === "win32"
    ? { command: "taskkill", args: ["/T", "/F", "/PID", String(pid)] }
    : { command: "pkill", args: ["-9", "-P", String(pid)] }
}

// How long a tree stop may take before it counts as failed; the same 10 s grace memory-core gives a git
// it stops (GIT_KILL_GRACE_MS).
export const SENPI_TREE_STOP_DEADLINE_MS = 10_000

// The group kill for a run spawned with senpiRunSpawnOptions, for cleanup paths that cannot await. POSIX
// signals the run's process group exactly as `process.kill(-pid, signal)` does (and throws as it does, so
// callers keep their single-pid fallback). A win32 run is no group leader, so its tree is taken with
// taskkill /T /F, bounded by SENPI_TREE_STOP_DEADLINE_MS so a hung taskkill cannot hang the driver. A caller
// that must know the tree is gone uses stopSenpiRunTree instead.
export function killSenpiRunTree(pid, signal = "SIGKILL", platform = process.platform) {
  assertRunPid(pid)
  if (platform === "win32") {
    spawnSync("taskkill", senpiTreeKill(pid, platform).args, {
      stdio: "ignore",
      windowsHide: true,
      timeout: SENPI_TREE_STOP_DEADLINE_MS,
    })
    return
  }
  process.kill(-pid, signal)
}

export class SenpiRunTreeStopError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = "SenpiRunTreeStopError"
  }
}

// `-pid` for a pid of 0 (or a missing one coerced to it) is the caller's own process group, which from
// inside a PID namespace still reaches the processes outside it.
function assertRunPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new SenpiRunTreeStopError(`not a run process id: ${JSON.stringify(pid)}`)
}

/**
 * Ends one leftover process (its whole tree on win32) for a cleanup path that cannot await, and says whether
 * it worked: win32 runs `taskkill /T /F` bounded by `timeoutMs`; POSIX sends SIGKILL to the pid, and ESRCH
 * (already gone) counts as ended. Never throws, so a caller can always go on to write its evidence.
 */
export function endTreeSync(
  pid,
  { platform = process.platform, timeoutMs = SENPI_TREE_STOP_DEADLINE_MS, spawnSyncImpl = spawnSync } = {},
) {
  try {
    assertRunPid(pid)
  } catch (error) {
    return { ok: false, detail: error.message }
  }
  if (platform !== "win32") {
    try {
      process.kill(pid, "SIGKILL")
      return { ok: true, detail: `SIGKILL to pid ${pid}` }
    } catch (error) {
      if (error?.code === "ESRCH") return { ok: true, detail: `pid ${pid} already gone` }
      return { ok: false, detail: `pid ${pid} could not be signalled: ${error?.message ?? String(error)}` }
    }
  }
  const result = spawnSyncImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
    timeout: timeoutMs,
    env: withTelemetryOptOut(process.env),
  })
  if (result.error?.code === "ETIMEDOUT")
    return { ok: false, detail: `taskkill did not finish within ${timeoutMs}ms for pid ${pid}` }
  if (result.error !== undefined)
    return { ok: false, detail: `taskkill could not start for pid ${pid}: ${result.error.message}` }
  if (result.status !== 0) {
    const how = result.status === null ? `signal ${result.signal}` : `code ${result.status}`
    return { ok: false, detail: `taskkill exited with ${how} for pid ${pid}` }
  }
  return { ok: true, detail: `taskkill /T /F ended pid ${pid} and its descendants` }
}

const spawnTaskkill = (executable, args) =>
  spawn(executable, [...args], { stdio: "ignore", windowsHide: true, env: withTelemetryOptOut(process.env) })

async function stopProcessGroup(pid, deadlineMs) {
  const deadline = performance.now() + deadlineMs
  let signalled = false
  try {
    process.kill(-pid, "SIGKILL")
    signalled = true
    // Closing the last pipe does not imply the kernel has reaped every descendant.
    for (;;) {
      try {
        process.kill(-pid, 0)
      } catch (error) {
        // A denied probe still indicates a present group. Only ESRCH proves it vanished.
        if (error?.code !== "EPERM" || performance.now() >= deadline) throw error
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) break
      await delay(Math.min(10, remaining))
    }
  } catch (error) {
    if (error?.code === "ESRCH")
      return signalled ? `SIGKILL to process group ${pid}` : `process group ${pid} already gone`
    throw new SenpiRunTreeStopError(`process group ${pid} could not be ${signalled ? "checked" : "signalled"}`, {
      cause: error,
    })
  }
  throw new SenpiRunTreeStopError(`process group ${pid} still present after ${deadlineMs}ms`)
}

/**
 * Ends a run's whole process tree and proves it, mirroring memory-core's createWindowsGitTreeStopper.
 * win32: `taskkill /T /F` bounded by `deadlineMs`, resolved only on exit code 0; a taskkill that cannot
 * start, exits nonzero, or misses the deadline (it is then killed) rejects with SenpiRunTreeStopError.
 * POSIX: send SIGKILL once, then probe the group until ESRCH. Reject if it still exists at `deadlineMs`.
 * Resolves with a description of what ended the tree.
 */
export function stopSenpiRunTree(
  pid,
  { deadlineMs = SENPI_TREE_STOP_DEADLINE_MS, platform = process.platform, spawnProcess = spawnTaskkill } = {},
) {
  try {
    assertRunPid(pid)
  } catch (error) {
    return Promise.reject(error)
  }
  if (platform !== "win32") return stopProcessGroup(pid, deadlineMs)
  return new Promise((resolve, reject) => {
    let finished = false
    let deadline
    const fail = (error) => {
      if (finished) return
      finished = true
      clearTimeout(deadline)
      reject(error)
    }
    let taskkill
    try {
      taskkill = spawnProcess("taskkill", senpiTreeKill(pid, platform).args)
    } catch (error) {
      fail(new SenpiRunTreeStopError(`taskkill could not start for pid ${pid}`, { cause: error }))
      return
    }
    deadline = setTimeout(() => {
      taskkill.kill("SIGKILL")
      fail(new SenpiRunTreeStopError(`taskkill did not finish within ${deadlineMs}ms for pid ${pid}`))
    }, deadlineMs)
    taskkill.once("error", (error) => {
      fail(new SenpiRunTreeStopError(`taskkill could not start for pid ${pid}`, { cause: error }))
    })
    taskkill.once("exit", (code, signal) => {
      if (code !== 0) {
        fail(
          new SenpiRunTreeStopError(
            `taskkill exited with ${code === null ? `signal ${signal}` : `code ${code}`} for pid ${pid}`,
          ),
        )
        return
      }
      if (finished) return
      finished = true
      clearTimeout(deadline)
      resolve(`taskkill /T /F ended pid ${pid} and its descendants`)
    })
  })
}
