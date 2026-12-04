import { join } from "node:path"
import { lstatSync, type BigIntStats } from "../fs/resilient"
import type { GitRevisionRunner } from "./repo-revision-reads"

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const MAX_ENTRIES = 256
const verified = new Map<string, { readonly tree: string; readonly stamp: string }>()
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const identity = (entry: BigIntStats) => `${entry.dev}:${entry.ino}`
const stampOf = (entry: BigIntStats | undefined) =>
  entry === undefined ? "-" : `${identity(entry)}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`
const objectPath = (objects: string, id: string) => join(objects, id.slice(0, 2), id.slice(2))

// Only fingerprint a regular local object store. Git remains authoritative for alternates and worktree gitfiles.
function objectStoreStamp(dir: string, revision: string, tree: string): string | undefined {
  try {
    const gitDir = join(dir, ".git")
    const gitStat = stat(gitDir)
    if (!gitStat?.isDirectory() || stat(join(gitDir, "commondir"))) return undefined
    const objects = join(gitDir, "objects")
    const objectsStat = stat(objects)
    if (!objectsStat?.isDirectory() || stat(join(objects, "info", "alternates"))) return undefined
    const objectsToCheck = [stat(objectPath(objects, revision)), stat(objectPath(objects, tree))]
    if (objectsToCheck.some((entry) => entry !== undefined && !entry.isFile())) return undefined
    const pack = stat(join(objects, "pack"))
    if (pack !== undefined && !pack.isDirectory()) return undefined
    return [identity(gitStat), identity(objectsStat), stampOf(pack), ...objectsToCheck.map(stampOf)].join("/")
  } catch (error) {
    if (error instanceof Error && "code" in error) return undefined
    throw error
  }
}

/** Detect the loss of the root tree required by a cached projection without spawning Git on a stable warm turn. */
export async function verifyRootTree(git: GitRevisionRunner, dir: string, revision: string): Promise<void> {
  const key = `${dir}\0${revision}`
  const known = verified.get(key)
  if (known !== undefined && objectStoreStamp(dir, revision, known.tree) === known.stamp) return
  verified.delete(key)

  const ref = `${revision}^{tree}`
  const args = ["--git-dir=.git", "cat-file", "-e", ref]
  if (!OID.test(revision)) {
    await git.run(args, 5_000)
    return
  }
  const tree = (await git.run(["--git-dir=.git", "rev-parse", "--verify", ref], 5_000)).stdout.trim()
  const stamp = OID.test(tree) ? objectStoreStamp(dir, revision, tree) : undefined
  await git.run(args, 5_000)
  if (stamp === undefined) return
  verified.set(key, { tree, stamp })
  if (verified.size > MAX_ENTRIES) {
    const oldest = verified.keys().next().value
    if (oldest !== undefined) verified.delete(oldest)
  }
}
