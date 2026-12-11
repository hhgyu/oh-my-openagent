import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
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

// Symlinks and junctions resolved through the nearest existing ancestor, so a path that does not exist yet still
// resolves where it would be created.
function resolvedPath(path: string): string {
  const missing: string[] = []
  let current = resolve(path)
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing.reverse())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      missing.push(basename(current))
      current = parent
    }
  }
}

// The goal file an eval kernel is pinned to: its directory resolved, its own name kept, so a goal file that is itself a
// link stays visible as a link to the SDK's refusal.
export function pinnedGoalFile(file: string): string {
  return join(resolvedPath(dirname(file)), basename(file))
}

const caseInsensitivePaths = process.platform === "win32" || process.platform === "darwin"

// Filesystem identity: the resolved path, case folded where the platform's paths are case-insensitive.
export function physicalPath(path: string): string {
  const resolved = resolvedPath(path)
  return caseInsensitivePaths ? resolved.toLowerCase() : resolved
}

// The physical path of a real (non-link) directory entry, derived from its parent's without touching the disk.
export function physicalChild(parentPhysical: string, name: string): string {
  return join(parentPhysical, caseInsensitivePaths ? name.toLowerCase() : name)
}

export function samePhysicalPath(a: string, b: string): boolean {
  return physicalPath(a) === physicalPath(b)
}

// `<home>/.omo` is the OmO home (its `desktop*` entries are the desktop app's live data): no project goal is read from
// or written to the home directory itself or anything that resolves inside the OmO home.
export function isReservedGoalDirectory(directory: string, home: string = homedir()): boolean {
  return reservedPhysicalPath(home)(physicalPath(directory))
}

// The same rule over already-resolved physical paths, with the home paths resolved once for many candidates.
export function reservedPhysicalPath(home: string = homedir()): (physical: string) => boolean {
  const homePhysical = physicalPath(home)
  const omoHome = physicalPath(join(home, ".omo"))
  return (physical) => {
    if (physical === homePhysical) return true
    const rel = relative(omoHome, physical)
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }
}

// The project's `.omo/goal` is also the cwd candidate the agent-toolkit SDK reads a driver goal from. When the project
// directory is the home directory, `<project>/.omo` is the OmO home, which no project state may write into; the same
// holds when the project directory itself or its `.omo/goal` resolves into the OmO home. The temp bucket key is unchanged from earlier releases,
// and the bucket is refused as well when it resolves into the OmO home: no store is better than a reserved one.
export function goalStoreDir(projectDirectory: string, home: string = homedir()): string {
  const store = join(projectDirectory, ".omo", "goal")
  if (!isReservedGoalDirectory(projectDirectory, home) && !isReservedGoalDirectory(store, home)) return store
  const key = createHash("sha256").update(resolve(projectDirectory)).digest("hex").slice(0, 24)
  const bucket = join(tmpdir(), "omo-opencode-v2-goal", key)
  if (isReservedGoalDirectory(bucket, home))
    throw Error(`no goal store outside the OmO home is available for ${projectDirectory}`)
  return bucket
}

export function goalStoreRef(projectDirectory: string, sessionID: string, home?: string): GoalStoreRef {
  return { baseDir: goalStoreDir(projectDirectory, home), threadId: sessionID }
}

export function goalStoreFile(ref: GoalStoreRef): string {
  return join(ref.baseDir, `${encodeURIComponent(ref.threadId)}.json`)
}
