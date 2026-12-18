import { signalWindowsTree } from "../windows-taskkill-args"
import { runOwnedProcess } from "./owned-process"
import { defaultIsProcessAlive } from "./process-liveness"
import { parsePosixProcessTable, parseWindowsProcessTable, type ProcessInfo } from "./process-table"

export interface ProcessKiller {
  readonly isAlive: (pid: number, signal?: AbortSignal) => boolean | Promise<boolean>
  readonly kill: (pid: number, signal?: AbortSignal) => Promise<void>
  readonly terminate: (pid: number, signal?: AbortSignal) => Promise<void>
}

export function enumerateProcesses(
  platform: NodeJS.Platform = process.platform,
  signal?: AbortSignal,
): Promise<ProcessInfo[]> {
  return platform === "win32" ? enumerateWindowsProcesses(signal) : enumeratePosixProcesses(signal)
}

export function createDefaultProcessKiller(
  platform: NodeJS.Platform = process.platform,
  targets: readonly Pick<ProcessInfo, "pid" | "creationFileTime">[] = [],
): ProcessKiller {
  return platform === "win32"
    ? createWindowsKiller(new Map(targets.map((t) => [t.pid, t.creationFileTime])))
    : createPosixKiller()
}

function isAliveWithin(pid: number, signal?: AbortSignal): Promise<boolean> {
  return defaultIsProcessAlive(pid, signal === undefined ? {} : { signal })
}

function enumeratePosixProcesses(signal: AbortSignal | undefined): Promise<ProcessInfo[]> {
  return runOwnedProcess("ps", ["-eo", "pid=,ppid=,command="], signal === undefined ? {} : { signal }).then(
    parsePosixProcessTable,
  )
}

function enumerateWindowsProcesses(signal: AbortSignal | undefined): Promise<ProcessInfo[]> {
  const command = [
    "Get-CimInstance Win32_Process",
    "Select-Object ProcessId,ParentProcessId,CommandLine,@{Name='CreationFileTime';Expression={if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc().ToString() }}}",
    "ConvertTo-Json -Compress -Depth 2",
  ].join(" | ")
  return runOwnedProcess(
    "powershell.exe",
    ["-NoProfile", "-Command", command],
    signal === undefined ? {} : { signal },
  ).then(parseWindowsProcessTable)
}

function createPosixKiller(): ProcessKiller {
  return {
    isAlive: isAliveWithin,
    kill: (pid) => {
      process.kill(pid, "SIGKILL")
      return Promise.resolve()
    },
    terminate: (pid) => {
      process.kill(pid, "SIGTERM")
      return Promise.resolve()
    },
  }
}

function createWindowsKiller(identities: ReadonlyMap<number, string | undefined>): ProcessKiller {
  return {
    isAlive: isAliveWithin,
    kill: (pid, signal) => taskkill(pid, true, identities.get(pid), signal),
    terminate: (pid, signal) => taskkill(pid, false, identities.get(pid), signal),
  }
}

async function taskkill(
  pid: number,
  force: boolean,
  expected: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  if (expected && /^[1-9]\d*$/.test(expected)) {
    const sent = await signalWindowsTree(
      pid,
      force,
      async (args) => {
        await runOwnedProcess("taskkill.exe", args, signal === undefined ? {} : { signal })
      },
      BigInt(expected),
      signal,
    )
    if (sent) return
  }
  if (await isAliveWithin(pid, signal))
    throw new Error(`pid ${pid} was not signalled: its process tree could not be listed or is protected`)
}
