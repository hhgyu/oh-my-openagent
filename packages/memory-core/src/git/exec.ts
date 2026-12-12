import type { ChildProcess } from "node:child_process"
import { win32 } from "node:path"
import { GitNotFoundError } from "./errors"
import { memoryGitEnvironment } from "./exec-environment"
import { resolveHooksDir } from "./git-dir"
import type { GitTreeStopper } from "./stop-git-tree"

export interface GitExecOptions {
  cwd: string
  timeoutMs: number
  env?: NodeJS.ProcessEnv
  /** Explicit index for this invocation. An index inherited through env is ignored. */
  indexFile?: string
  stdin?: string | Buffer
  /** Stops the Git tree and rejects once the stop has completed. */
  signal?: AbortSignal
  /** After a timeout's SIGTERM, how long git gets to exit before SIGKILL (default GIT_KILL_GRACE_MS). */
  killGraceMs?: number
  /** After git exits normally, how long to wait for its pipes to close (default GIT_EXIT_DRAIN_MS). */
  exitDrainMs?: number
}

// A timed-out git first gets SIGTERM, on which it removes its own lock and temp files; SIGKILL
// follows only if it is still running after this grace. Killing outright stranded a HEAD.lock
// when a slow `git commit` was killed right after updating HEAD (omo #10199 field incident).
export const GIT_KILL_GRACE_MS = 10_000

// A hook's background child can inherit git's stdout/stderr and hold them open long after git has
// exited, so `close` may never come while it lives. Git's own output is written before it exits;
// this bounded drain only catches the last buffered chunks (omo #10199 review LOW 1).
export const GIT_EXIT_DRAIN_MS = 2_000

export interface GitExecResult {
  code: number
  stdout: string
  stderr: string
  /** Raw stdout for byte-framed output (`git cat-file --batch`); injected execs may omit it. */
  stdoutBytes?: Buffer
  /** How the child ended, so a silent non-zero exit can be told apart from an external kill (#11943). */
  termination?: GitTermination
}

export interface GitTermination {
  readonly signal: NodeJS.Signals | null
  readonly elapsedMs: number
}

export interface GitExec {
  run(argv: readonly string[], options: GitExecOptions): Promise<GitExecResult>
}

export interface NodeGitExecRuntime {
  platform?: NodeJS.Platform
  /** Overrides the default Windows tree stop or POSIX process group stop. */
  treeStopper?: GitTreeStopper
  /** Observes each git child a tree-stopped run spawns, once its exec listeners are attached (tests). */
  onSpawn?: (child: ChildProcess) => void
  runCommand?: (
    executable: string,
    argv: readonly string[],
    options: GitExecOptions,
    environment: NodeJS.ProcessEnv,
  ) => Promise<GitExecResult>
}

const WINDOWS_GIT_CANDIDATES = [
  ["ProgramFiles", ["Git", "cmd", "git.exe"]],
  ["ProgramW6432", ["Git", "cmd", "git.exe"]],
  ["ProgramFiles(x86)", ["Git", "cmd", "git.exe"]],
  ["LOCALAPPDATA", ["Programs", "Git", "cmd", "git.exe"]],
] as const

function environmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  for (const [key, value] of Object.entries(environment)) {
    if (key.toLowerCase() !== name.toLowerCase() || value === undefined) continue
    const trimmed = value.trim()
    if (trimmed.length > 0) return trimmed
  }
  return undefined
}

function windowsGitExecutables(environment: NodeJS.ProcessEnv): string[] {
  const seen = new Set<string>()
  const candidates: string[] = []

  for (const [environmentName, pathParts] of WINDOWS_GIT_CANDIDATES) {
    const root = environmentValue(environment, environmentName)
    if (root === undefined || !/^[A-Za-z]:[\\/]/.test(root)) continue

    const candidate = win32.join(root, ...pathParts)
    const normalizedCandidate = win32.normalize(candidate).toLowerCase()
    if (seen.has(normalizedCandidate)) continue
    seen.add(normalizedCandidate)
    candidates.push(candidate)
  }

  return candidates
}

function isGitNotFoundFromEnoent(error: unknown): error is GitNotFoundError {
  if (!(error instanceof GitNotFoundError) || !(error.cause instanceof Error)) return false
  return (error.cause as NodeJS.ErrnoException).code === "ENOENT"
}

// Any index-reading command (`status`, `add`, `diff`), not only commit, starts the builtin fsmonitor
// daemon when a user's config enables it; the daemon then outlives git, holds the activity fd and
// keeps the repo busy (#10391). Command-line `-c` outranks every config file and reaches hooks too.
const NO_FSMONITOR = ["-c", "core.fsmonitor=false"] as const

export function createNodeGitExec(runtime: NodeGitExecRuntime = {}): GitExec {
  const platform = runtime.platform ?? process.platform
  // Memory Git is a background operation. A private POSIX group deliberately has no controlling TTY.
  const ownProcessGroup = platform !== "win32" && runtime.treeStopper === undefined
  const runWithTreeStop: NonNullable<NodeGitExecRuntime["runCommand"]> = async (
    executable,
    argv,
    options,
    environment,
  ) => {
    const { runGitWithTreeStop } = await import("./exec-tree-stop-run")
    const treeStopper =
      runtime.treeStopper ??
      (ownProcessGroup
        ? (await import("./stop-git-process-group")).stopGitProcessGroup
        : (await import("./stop-git-tree")).createWindowsGitTreeStopper(environment))
    return runGitWithTreeStop(executable, argv, options, environment, {
      treeStopper,
      ownProcessGroup,
      onSpawn: runtime.onSpawn,
    })
  }
  const runCommand = runtime.runCommand ?? runWithTreeStop

  return {
    async run(callerArgv, options) {
      const argv = [...NO_FSMONITOR, "-c", `core.hooksPath=${resolveHooksDir(options.cwd)}`, ...callerArgv]
      // Never the caller's raw environment: an inherited GIT_CONFIG_* or GIT_DIR would redirect this git (#12354).
      const filtered = memoryGitEnvironment(options.env ?? process.env, platform)
      const environment =
        options.indexFile === undefined ? filtered : { ...filtered, GIT_INDEX_FILE: options.indexFile }
      try {
        return await runCommand("git", argv, options, environment)
      } catch (error) {
        if (platform !== "win32" || !isGitNotFoundFromEnoent(error)) throw error

        for (const fallback of windowsGitExecutables(environment)) {
          try {
            return await runCommand(fallback, argv, options, environment)
          } catch (fallbackError) {
            if (isGitNotFoundFromEnoent(fallbackError)) continue
            throw fallbackError
          }
        }

        throw error
      }
    },
  }
}
