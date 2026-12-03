import { join } from "node:path"
import { runGit } from "../commands/repo"
import type { MemoryCommandDeps, MemoryCommandIdentity } from "../commands/types"
import { existsSync } from "../fs/resilient"
import { GitError } from "../git/errors"
import type { DoctorCheck } from "./checks"

export async function checkRepository(deps: MemoryCommandDeps, identity: MemoryCommandIdentity): Promise<DoctorCheck> {
  const repo = identity.identityPaths.repo
  if (!existsSync(join(repo, ".git"))) {
    return { name: "repository", level: "fail", detail: `missing at ${repo}; run /memfs init to create it` }
  }

  const unavailable = (reason: string): DoctorCheck => ({
    name: "repository",
    level: "warn",
    detail: `${repo} (git pack count unavailable: ${reason})`,
  })
  try {
    const counts = await runGit(deps, repo, ["count-objects", "-v"])
    if (counts.code !== 0) return unavailable(counts.stderr.trim().slice(0, 300) || `Git exited ${counts.code}`)
    const packs = /^packs: (\d+)$/m.exec(counts.stdout)?.[1]
    return packs === undefined
      ? unavailable("Git did not report a pack count")
      : { name: "repository", level: "ok", detail: `${repo} (git packs: ${packs})` }
  } catch (error) {
    if (error instanceof GitError) return unavailable(error.message)
    throw error
  }
}
