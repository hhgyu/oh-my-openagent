import { redactSecretLikeMaterial } from "@oh-my-opencode/memory-core"
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "@oh-my-opencode/memory-core/fs"
import { fileURLToPath } from "node:url"

import { childFailureCause } from "./failure-detail"

const SUPERVISOR_STDERR_MAX_BYTES = 16 * 1024
// A line longer than the kept tail is cut mid-text; this much more goes, so the rest of a cut secret goes with it.
const CUT_LINE_MARGIN_BYTES = 1024

export function definedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))
}

export function defaultSupervisorPath(): string {
  const override = process.env.OMO_MEMORY_RUN_SUPERVISOR_PATH
  if (override !== undefined && override.trim().length > 0) return override
  const bundled = fileURLToPath(new URL("./memory-run-supervisor.mjs", import.meta.url))
  if (existsSync(bundled)) return bundled
  return fileURLToPath(new URL("./memory-run-supervisor.ts", import.meta.url))
}

// The memory hooks run the staged-commit checker through the engine's own runtime and the bundled
// supervisor entry (`--memory-hook`), the same way the supervisor itself is spawned.
export function memoryHookChecker(): { readonly execPath: string; readonly script: string } {
  return { execPath: process.execPath, script: defaultSupervisorPath() }
}

export async function installRepoHooks(dir: string): Promise<void> {
  const { installHooks } = await import("#omo-memory-memfs-runtime")
  await installHooks(dir, { checker: memoryHookChecker() })
}

const NODE_SIGNALS = new Set<NodeJS.Signals>([
  "SIGABRT",
  "SIGALRM",
  "SIGBUS",
  "SIGCHLD",
  "SIGCONT",
  "SIGFPE",
  "SIGHUP",
  "SIGILL",
  "SIGINT",
  "SIGIO",
  "SIGIOT",
  "SIGKILL",
  "SIGPIPE",
  "SIGPOLL",
  "SIGPROF",
  "SIGPWR",
  "SIGQUIT",
  "SIGSEGV",
  "SIGSTKFLT",
  "SIGSTOP",
  "SIGSYS",
  "SIGTERM",
  "SIGTRAP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
  "SIGURG",
  "SIGUSR1",
  "SIGUSR2",
  "SIGVTALRM",
  "SIGWINCH",
  "SIGXCPU",
  "SIGXFSZ",
])

export function isNodeSignal(signal: string | null): signal is NodeJS.Signals {
  return signal !== null && NODE_SIGNALS.has(signal as NodeJS.Signals)
}

/**
 * Cuts the supervisor's kept error output to its last lines and returns the one line that names its
 * failure, with secrets masked. The cut falls on a line boundary so no secret is left half unmasked.
 */
export function supervisorFailureCause(path: string): string | undefined {
  try {
    const { tail, cut } = readFileEnd(path, SUPERVISOR_STDERR_MAX_BYTES)
    let content = tail
    if (cut) {
      const lineEnd = tail.indexOf("\n")
      const wholeLines = tail.subarray(lineEnd === -1 ? tail.length : lineEnd + 1)
      content = wholeLines.toString("utf8").trim().length > 0 ? wholeLines : tail.subarray(CUT_LINE_MARGIN_BYTES)
      writeFileSync(path, content)
    }
    return childFailureCause(redactSecretLikeMaterial(content.toString("utf8")))
  } catch (error) {
    return error instanceof Error ? `its error output could not be read: ${error.message}` : undefined
  }
}

/** The last `maxBytes` of a file, and whether anything came before them. */
function readFileEnd(path: string, maxBytes: number): { readonly tail: Buffer; readonly cut: boolean } {
  const file = openSync(path, "r")
  try {
    const { size } = fstatSync(file)
    const buffer = Buffer.alloc(Math.min(size, maxBytes))
    const read = readSync(file, buffer, 0, buffer.length, size - buffer.length)
    return { tail: buffer.subarray(0, read), cut: size > maxBytes }
  } finally {
    closeSync(file)
  }
}

export function readTail(path: string, maxBytes: number): string {
  try {
    const content = readFileSync(path, "utf8")
    if (Buffer.byteLength(content, "utf8") <= maxBytes) return content
    return `[truncated to last ${maxBytes} bytes]\n${content.slice(-maxBytes)}`
  } catch (error) {
    return error instanceof Error ? `[failed to read child output: ${error.message}]` : "[failed to read child output]"
  }
}
