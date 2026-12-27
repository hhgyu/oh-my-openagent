import type { GitTermination } from "./exec"

export class GitError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = new.target.name
  }
}

/** Something else holds the repository or one of its files; the same work succeeds once it lets go. */
export class GitBusyError extends GitError {
  readonly gitBusy = true
}

// By marker, not class: a host may bundle more than one copy of this module.
export function isGitBusyError(error: unknown): error is Error {
  return error instanceof Error && "gitBusy" in error && error.gitBusy === true
}

export class GitCommandError extends GitError {
  readonly detail: string

  constructor(
    readonly argv: readonly string[],
    readonly code: number,
    readonly stdout: string,
    readonly stderr: string,
    readonly termination?: GitTermination,
  ) {
    const detail = stderr.trim() || stdout.trim() || silentExitDetail(code, termination)
    super(`git ${argv.join(" ")} failed: ${detail}`)
    this.detail = detail
  }
}

/** Git returned a failure from commit without advancing HEAD. */
export class GitCommitRejectedError extends GitCommandError {
  constructor(error: GitCommandError) {
    super(error.argv, error.code, error.stdout, error.stderr, error.termination)
    this.cause = error
  }
}

function silentExitDetail(code: number, termination: GitTermination | undefined): string {
  if (termination === undefined) return `exit code ${code}`
  const signal = termination.signal === null ? "no signal" : `signal ${termination.signal}`
  return `exit code ${code} with no output (${signal}, after ${termination.elapsedMs}ms)`
}

export class GitTimeoutError extends GitError {
  constructor(
    readonly argv: readonly string[],
    readonly timeoutMs: number,
  ) {
    super(`git ${argv.join(" ")} timed out after ${timeoutMs}ms`)
  }
}

export class GitAbortedError extends GitError {
  constructor(readonly argv: readonly string[]) {
    super(`git ${argv.join(" ")} was cancelled`)
  }
}

export class GitNotFoundError extends GitError {
  constructor(options?: ErrorOptions) {
    super("Git is required for memory storage but was not found on PATH.", options)
  }
}

export class DirtyRepoError extends GitError {
  constructor(
    readonly porcelain: string,
    readonly encodingDiagnostics: readonly string[],
  ) {
    const encoding =
      encodingDiagnostics.length > 0 ? ` Dirty markdown encoding issue(s): ${encodingDiagnostics.join("; ")}.` : ""
    super(
      `Memory repo has uncommitted changes. Commit, discard, or sync them before using memory tools.\n${porcelain.trimEnd()}${encoding}`,
    )
  }
}

export class NoEffectiveChangesError extends GitError {
  constructor(readonly paths: readonly string[]) {
    super(`Memory write produced no effective changes for: ${paths.join(", ")}`)
  }
}

export class InvalidGitPathError extends GitError {}
