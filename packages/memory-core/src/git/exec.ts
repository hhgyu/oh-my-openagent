import type { ChildProcess } from "node:child_process"
import { memoryGitEnvironment, withMemoryHooksPath, withNoOptionalLocks } from "./exec-environment"
import { resolveHooksDir } from "./git-dir"
import type { GitTreeStopper } from "./stop-git-tree"
import { createWin32GitResolver, type GitCommandRunner, runWin32Git } from "./win32-git-launch"
import type { IsFile } from "./win32-executable"

export interface GitExecOptions {
  cwd: string
  timeoutMs: number
  env?: NodeJS.ProcessEnv
  /** Explicit index for this invocation. An index inherited through env is ignored. */
  indexFile?: string
  stdin?: string | Buffer
  /** Stops the Git tree and rejects once the stop has completed. */
  signal?: AbortSignal
  /** Runs once this git may start (activity lock held), directly before the spawn; a throw means it never starts. */
  beforeSpawn?: () => void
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
  runCommand?: GitCommandRunner
  /** Windows only: whether a path names a file, for resolving git from PATH (tests model a Windows disk). */
  isFile?: IsFile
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
    _platform,
    launch,
  ) => {
    const { runGitWithTreeStop } = await import("./exec-tree-stop-run")
    const treeStopper =
      runtime.treeStopper ??
      (ownProcessGroup
        ? (await import("./stop-git-process-group")).stopGitProcessGroup
        : (await import("./stop-git-tree")).createWindowsGitTreeStopper(environment))
    return runGitWithTreeStop(executable, argv, options, environment, {
      treeStopper,
      verbatimArguments: launch?.verbatimArguments === true,
      ownerOnly: platform !== "win32",
      ownProcessGroup,
      onSpawn: runtime.onSpawn,
    })
  }
  const runCommand = runtime.runCommand ?? runWithTreeStop
  const win32Git = createWin32GitResolver(runtime.isFile)

  return {
    async run(callerArgv, options) {
      const argv = [...NO_FSMONITOR, ...callerArgv]
      // Never the caller's raw environment: an inherited GIT_CONFIG_* or GIT_DIR would redirect this git (#12354).
      // A global core.hooksPath silently redirects hook lookup away from the hooks memory installs, so every commit
      // through this boundary would skip its own pre-commit, commit-msg and post-commit hooks (#12367): pin the memory
      // hooks directory, in the environment rather than argv (#15981); it is inert for commands that run no hooks.
      // GIT_OPTIONAL_LOCKS=0 skips opportunistic index refreshes during read-only commands (`status`, `diff`,
      // `diff-files`) so a SIGKILL during a read cannot leave a stranded 0-byte `.git/index.lock` (#17213);
      // mutating commands still take required locks.
      const filtered = withNoOptionalLocks(
        withMemoryHooksPath(memoryGitEnvironment(options.env ?? process.env, platform), resolveHooksDir(options.cwd)),
        platform,
      )
      const environment =
        options.indexFile === undefined ? filtered : { ...filtered, GIT_INDEX_FILE: options.indexFile }
      // On Windows git is started by an absolute path (from PATH, then the Git for Windows install locations), never looked up in the memory repository (#12146).
      if (platform === "win32") return runWin32Git(argv, options, environment, runCommand, win32Git)
      return runCommand("git", argv, options, environment, platform)
    },
  }
}
