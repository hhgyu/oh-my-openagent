import { runGit } from "../commands/repo"
import type { MemoryCommandDeps } from "../commands/types"
import { GitError } from "../git/errors"

export async function probeDoctorGit(
  deps: MemoryCommandDeps,
  repo: string,
  argv: readonly string[],
): Promise<{ readonly stdout: string } | { readonly error: string }> {
  try {
    const result = await runGit(deps, repo, argv)
    return result.code === 0
      ? { stdout: result.stdout }
      : { error: result.stderr.trim().slice(0, 300) || `Git exited ${result.code}` }
  } catch (error) {
    if (error instanceof GitError) return { error: error.message }
    throw error
  }
}
