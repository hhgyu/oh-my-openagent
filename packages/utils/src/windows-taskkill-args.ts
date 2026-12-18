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
): Promise<string[]> {
  const args = await windowsTreeKillArgsAsync(pid, process.pid, undefined, { identities, signal })
  // The shared planner falls back to recursive termination when enumeration fails.
  // These callers cannot establish descendant ownership without the process table.
  if (args.includes("/T")) return []
  return force ? args : args.filter((arg) => arg !== "/F")
}

export async function signalWindowsTree(
  pid: number,
  force: boolean,
  dispatch: (args: string[]) => Promise<void>,
  expected: bigint | HeldProcess | (() => boolean),
  signal?: AbortSignal,
): Promise<boolean> {
  const identities = new Map<number, bigint>()
  const args = await windowsTaskkillArgs(pid, force, identities, signal)
  signal?.throwIfAborted()
  if (!args.length || (typeof expected === "bigint" && identities.get(pid) !== expected)) return false
  const held: HeldProcess[] = []
  try {
    for (const [target, ticks] of identities) {
      const handle = await holdProcess(target)
      if (!handle) return false
      held.push(handle)
      if (target === pid && typeof expected === "object" && handle.creationTicks !== expected.creationTicks)
        return false
      // CIM reports microseconds, GetProcessTimes reports 100 ns ticks.
      const delta = handle.creationTicks - ticks
      if (delta < -10n || delta > 10n || handle.exitTicks() !== null) return false
    }
    signal?.throwIfAborted()
    if (typeof expected === "function" && !expected()) return false
    await dispatch(args)
    return true
  } finally {
    for (const handle of held) handle.release()
  }
}
