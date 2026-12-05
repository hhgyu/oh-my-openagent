import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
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

// Filesystem identity: symlinks and junctions resolved, and case folded where the platform's paths are case-insensitive.
export function physicalPath(path: string): string {
  let resolved = resolve(path)
  try {
    resolved = realpathSync.native(resolved)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved
}

export function samePhysicalPath(a: string, b: string): boolean {
  return physicalPath(a) === physicalPath(b)
}

// The project's `.omo/goal` is also the cwd candidate the agent-toolkit SDK reads a driver goal from. When the project
// directory is the home directory, `<project>/.omo` is the OmO home, which no project state may write into.
export function goalStoreDir(projectDirectory: string, home: string = homedir()): string {
  if (samePhysicalPath(projectDirectory, home)) {
    const key = createHash("sha256").update(physicalPath(projectDirectory)).digest("hex").slice(0, 24)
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
