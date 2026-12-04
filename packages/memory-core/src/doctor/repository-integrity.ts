import { runGit } from "../commands/repo"
import type { MemoryCommandDeps } from "../commands/types"
import { GitTimeoutError } from "../git/errors"
import type { GitExecResult } from "../git/exec"
import { FSCK_TIMEOUT_MS, fsckArgs } from "../git/repo-arguments"
import type { DoctorCheck } from "./checks"

export async function checkRepositoryIntegrity(deps: MemoryCommandDeps, repoDir: string): Promise<DoctorCheck> {
  const name = "repository-integrity"
  const failed = (command: string, result: GitExecResult): DoctorCheck => {
    const diagnostic = [result.stderr.trim(), result.stdout.trim()]
      .filter(Boolean)
      .join("; ")
      .replace(/\r?\n/g, "; ")
      .slice(0, 2_000)
    return {
      name,
      level: "fail",
      detail:
        `${command}: ${diagnostic || `Git exited ${result.code}`}. ` +
        `Back up ${repoDir}, including .git and uncommitted files, before trying to recover ` +
        "missing metadata or objects from a known-good backup. Do not use git reset --hard.",
    }
  }

  try {
    // fsck validates refs and the objects they reach, including HEAD's tree, but accepts an unborn branch.
    const full = await runGit(deps, repoDir, fsckArgs("full"), FSCK_TIMEOUT_MS).catch((error: unknown) => {
      if (!(error instanceof GitTimeoutError)) throw error
      return undefined
    })
    if (full !== undefined) {
      return full.code === 0 ? { name, level: "ok", detail: "git fsck passed" } : failed("git fsck", full)
    }

    const connectivity = await runGit(deps, repoDir, fsckArgs("connectivity"), FSCK_TIMEOUT_MS)
    return connectivity.code === 0
      ? { name, level: "warn", detail: "full git fsck timed out; connectivity passed" }
      : failed("git fsck --connectivity-only", connectivity)
  } catch (error) {
    return {
      name,
      level: "warn",
      detail: `could not complete the Git integrity check: ${String(error).slice(0, 300)}`,
    }
  }
}
