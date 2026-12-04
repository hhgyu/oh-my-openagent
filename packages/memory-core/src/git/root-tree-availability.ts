import { join } from "node:path"
import { lstatSync, type BigIntStats } from "../fs/resilient"
import type { GitExecResult } from "./exec"
import { GIT_OBJECT_ID } from "./repo-head"

const verified = new Map<string, { readonly tree: string; readonly stamp: string }>()
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const stampOf = (entry: BigIntStats | undefined) => entry && `${entry.dev}:${entry.ino}:${entry.ctimeNs}`
const objectPath = (objects: string, id: string) => join(objects, id.slice(0, 2), id.slice(2))

// Only fingerprint a regular local object store. Git remains authoritative for alternates and worktree gitfiles.
function objectStoreStamp(dir: string, revision: string, tree: string): string | undefined {
  try {
    const gitDir = join(dir, ".git")
    if (!stat(gitDir)?.isDirectory() || stat(join(gitDir, "commondir"))) return undefined
    const objects = join(gitDir, "objects")
    if (!stat(objects)?.isDirectory() || stat(join(objects, "info", "alternates"))) return undefined
    return [join(objects, "pack"), objectPath(objects, revision), objectPath(objects, tree)]
      .map((path) => stampOf(stat(path)))
      .join("/")
  } catch {
    return undefined
  }
}

/** Detect the loss of the root tree required by a cached projection without spawning Git on a stable warm turn. */
export async function verifyRootTree(
  dir: string,
  revision: string,
  run: (args: readonly string[]) => Promise<GitExecResult>,
): Promise<void> {
  const key = `${dir}\0${revision}`
  const known = verified.get(key)
  if (known !== undefined && objectStoreStamp(dir, revision, known.tree) === known.stamp) return

  const ref = `${revision}^{tree}`
  const tree = (await run(["--git-dir=.git", "rev-parse", "--verify", "--end-of-options", ref])).stdout.trim()
  const stamp =
    GIT_OBJECT_ID.test(revision) && GIT_OBJECT_ID.test(tree) ? objectStoreStamp(dir, revision, tree) : undefined
  await run(["--git-dir=.git", "cat-file", "-e", ref])
  if (stamp === undefined) return
  if (!known && verified.size >= 256) verified.delete(verified.keys().next().value ?? "")
  verified.set(key, { tree, stamp })
}
