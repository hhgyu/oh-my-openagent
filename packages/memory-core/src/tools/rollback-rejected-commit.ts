import type { GitCommitRejectedError, GitMemoryRepo } from "../git"

export async function rollbackRejectedMemoryCommit(
  repo: GitMemoryRepo,
  paths: readonly string[],
  error: GitCommitRejectedError,
): Promise<Error> {
  try {
    await repo.restorePaths(paths)
  } catch (rollbackError) {
    throw new AggregateError(
      [error, rollbackError],
      `Could not roll back the rejected memory write; restore or remove: ${paths.join(", ")}. ${error.message}`,
    )
  }
  const detail = error.stderr.trim() || error.stdout.trim() || `git exited with code ${error.code}`
  return new Error(`Git rejected the commit. Nothing was saved: ${detail}`, { cause: error })
}
