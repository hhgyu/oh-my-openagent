import { createHash } from "node:crypto"
import { constants, copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { GoalStoreRef } from "./engine"

export interface GoalStoreLocation {
  readonly directory: string
  readonly project?: { readonly id: string; readonly canonical: string }
}

const GLOBAL_PROJECT_ID = "global"

// A session keeps one goal while it moves between the worktrees of its project. The host serves each directory from
// its own plugin instance, so a store under the instance directory loses the goal at the first location switch. The
// project's canonical directory is the same for every worktree of a repository (`project.directory` is the current
// worktree); outside a repository the session directory stays.
export function goalStoreRoot(location: GoalStoreLocation): string {
  const project = location.project
  return project !== undefined && project.id !== GLOBAL_PROJECT_ID && project.canonical !== ""
    ? project.canonical
    : location.directory
}

// The project's `.omo/goal` is also the cwd candidate the agent-toolkit SDK reads a driver goal from. When the project
// directory is the home directory, `<project>/.omo` is the OmO home, which no project state may write into.
export function goalStoreDir(projectDirectory: string, home: string = homedir()): string {
  if (resolve(projectDirectory) === resolve(home)) {
    const key = createHash("sha256").update(resolve(projectDirectory)).digest("hex").slice(0, 24)
    return join(tmpdir(), "omo-opencode-v2-goal", key)
  }
  return join(projectDirectory, ".omo", "goal")
}

export function goalStoreRef(projectDirectory: string, sessionID: string, home?: string): GoalStoreRef {
  return { baseDir: goalStoreDir(projectDirectory, home), threadId: sessionID }
}

export function goalStoreFile(ref: GoalStoreRef): string {
  return join(ref.baseDir, `${encodeURIComponent(ref.threadId)}.json`)
}

// An existing project goal wins over the legacy session-directory file; the exclusive copy never overwrites a writer.
export function adoptLegacyGoal(ref: GoalStoreRef, legacyBaseDir: string): boolean {
  if (resolve(legacyBaseDir) === resolve(ref.baseDir)) return false
  const target = goalStoreFile(ref)
  const legacy = goalStoreFile({ baseDir: legacyBaseDir, threadId: ref.threadId })
  if (existsSync(target) || !existsSync(legacy)) return false
  mkdirSync(ref.baseDir, { recursive: true })
  try {
    copyFileSync(legacy, target, constants.COPYFILE_EXCL)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
  rmSync(legacy, { force: true })
  return true
}
