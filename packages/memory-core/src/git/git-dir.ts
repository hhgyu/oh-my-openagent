import { isAbsolute, join, resolve } from "node:path"
import { existsSync, readFileSync, statSync } from "../fs/resilient"

/** Linked worktrees share the Git directory identified by their commondir file. */
export function resolveCommonGitDir(repoPath: string): string {
  const dotGit = resolve(repoPath, ".git")
  if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) return dotGit

  const pointer = readFileSync(dotGit, "utf8").trim()
  const match = /^gitdir:\s*(.+)$/.exec(pointer)
  if (!match?.[1]) return dotGit

  const gitDir = absolutize(match[1].trim(), repoPath)
  const commonDirFile = join(gitDir, "commondir")
  if (!existsSync(commonDirFile)) return gitDir
  return absolutize(readFileSync(commonDirFile, "utf8").trim(), gitDir)
}

export function resolveHooksDir(repoPath: string): string {
  return join(resolveCommonGitDir(repoPath), "hooks")
}

function absolutize(path: string, base: string): string {
  return isAbsolute(path) ? path : resolve(base, path)
}
