import { lstat, mkdir, realpath, rm, rmdir, stat } from "node:fs/promises"
import path from "node:path"

/** What tells the directory `mkdir` made from another one that took its place. */
export interface WorktreeIdentity {
  readonly realPath: string
  readonly dev: string
  readonly ino: string
}

export async function identifyDirectory(directory: string): Promise<WorktreeIdentity> {
  const stats = await lstat(directory, { bigint: true })
  return { realPath: await realpath(directory), dev: String(stats.dev), ino: String(stats.ino) }
}

export interface MemberWorktree {
  readonly worktreeIdentity?: WorktreeIdentity
  readonly worktreePath?: string
  /** The topmost directory `mkdir` made for `worktreePath`; absent when the path already existed. */
  readonly worktreeCreated?: string
  /** The parents made with it, nearest first. Teardown removes only these, and only while they are still the same. */
  readonly worktreeParentIdentities?: WorktreeIdentity[]
}

/** False for a directory that is already there: it is somebody else's. */
async function makeOne(directory: string): Promise<boolean> {
  try {
    await mkdir(directory)
    return true
  } catch (error) {
    if (codeOf(error) === "EEXIST" && (await stat(directory)).isDirectory()) return false
    throw error
  }
}

/** Makes `directory` and what is missing above it. Lists only what this call itself made, nearest first. */
async function makeOwn(directory: string): Promise<string[]> {
  try {
    return (await makeOne(directory)) ? [directory] : []
  } catch (error) {
    const parent = path.dirname(directory)
    if (codeOf(error) !== "ENOENT" || parent === directory) throw error
    const above = await makeOwn(parent)
    return (await makeOne(directory)) ? [directory, ...above] : []
  }
}

/** `path.resolve` removes "..", but the system follows a link first, so such a path can name another directory. */
const isPlainAbsolute = (value: string): boolean => path.isAbsolute(value) && !value.split(/[\\/]/).includes("..")

/** Makes the member's directory. What was already there is not claimed, so teardown leaves it. */
export async function claimWorktree(worktreePath: string): Promise<MemberWorktree & { readonly worktreePath: string }> {
  const target = isPlainAbsolute(worktreePath) ? path.resolve(worktreePath) : worktreePath
  const made = await makeOwn(target)
  const worktreeCreated = made.at(-1)
  if (worktreeCreated === undefined) return { worktreePath: target }
  const [worktreeIdentity, ...worktreeParentIdentities] = await Promise.all(made.map(identifyDirectory))
  return { worktreePath: target, worktreeCreated, worktreeIdentity, worktreeParentIdentities }
}

/** Windows can spell the directory `mkdir` made differently from the path it was asked for. Letter case has to match. */
const spelling = (value: string): string => path.toNamespacedPath(path.resolve(value))

/** The member's own directory and the parents made with it, or nothing when the record does not hold together. */
function madeDirectories(own: string, top: string): string[] {
  const directories: string[] = []
  for (let current = path.resolve(own); ; current = path.dirname(current)) {
    directories.push(current)
    if (spelling(current) === spelling(top)) return directories
    if (current === path.dirname(current)) return []
  }
}

/**
 * The one ownership check, for teardown and recovery. "owned" is a real directory that is still the one with the
 * recorded identity, at the recorded real path. Anything else that sits there, or a record without an identity, is
 * "foreign": nobody can tell that it is the team's, so it stays.
 */
export async function ownershipOf(
  directory: string,
  identity: WorktreeIdentity | undefined,
): Promise<"owned" | "gone" | "foreign"> {
  const stats = await lstat(directory, { bigint: true }).catch((error: unknown) => {
    if (codeOf(error) === "ENOENT") return "gone"
    if (codeOf(error) === "ENOTDIR") return "foreign"
    throw error
  })
  if (typeof stats === "string") return stats
  if (!identity || !stats.isDirectory()) return "foreign"
  if (String(stats.dev) !== identity.dev || String(stats.ino) !== identity.ino) return "foreign"
  return (await realpath(directory)) === identity.realPath ? "owned" : "foreign"
}

/** A parent made with the member's directory has no identity of its own: it has to lie where the recorded one says. */
async function areMadeParents(parents: readonly string[], identity: WorktreeIdentity | undefined): Promise<boolean> {
  let expected = identity?.realPath
  for (const parent of parents) {
    const stats = await lstat(parent).catch((error: unknown) => {
      if (codeOf(error) === "ENOENT") return "gone"
      if (codeOf(error) === "ENOTDIR") return "foreign"
      throw error
    })
    if (stats === "gone") return true
    if (stats === "foreign" || !expected || !stats.isDirectory()) return false
    expected = path.dirname(expected)
    if ((await realpath(parent)) !== expected) return false
  }
  return true
}

/**
 * Removes what team creation made for these members. A directory goes with its contents only when it is exactly the one
 * that was made. When parents were made with it, somebody else can work in them by now (#18263), so then only empty
 * directories go and the rest stays for the user. Without a record nobody knows who made the path, so it stays (#11072).
 * `kept` names the members' directories that were made but are still there, so that nobody takes them for removed.
 * A failure goes to `errors`. With `stopOnError` nothing more is removed after it; otherwise the others go on.
 */
export async function removeMemberWorktrees(
  members: readonly MemberWorktree[],
  { stopOnError = false }: { readonly stopOnError?: boolean } = {},
): Promise<{ removed: string[]; kept: string[]; errors: Error[] }> {
  const removed: string[] = []
  const kept: string[] = []
  const errors: Error[] = []
  const parents = new Map<string, WorktreeIdentity>()
  for (const { worktreePath, worktreeCreated, worktreeIdentity, worktreeParentIdentities } of members) {
    if (!worktreePath || !worktreeCreated) continue
    try {
      const isPlain = isPlainAbsolute(worktreePath) && isPlainAbsolute(worktreeCreated)
      // A record from before is trusted only when both paths are the same text.
      if (worktreePath === worktreeCreated || (isPlain && spelling(worktreePath) === spelling(worktreeCreated))) {
        const ownership = path.isAbsolute(worktreeCreated)
          ? await ownershipOf(worktreeCreated, worktreeIdentity)
          : "foreign"
        if (ownership === "foreign") {
          kept.push(worktreePath)
          continue
        }
        if (ownership === "owned" && worktreeIdentity) {
          await rm(worktreeIdentity.realPath, { recursive: true, force: true })
        }
        removed.push(worktreePath)
        continue
      }
      const [own, ...above] = isPlain ? madeDirectories(worktreePath, worktreeCreated) : []
      const ownership = own === undefined ? "foreign" : await ownershipOf(own, worktreeIdentity)
      if (
        own === undefined ||
        ownership === "foreign" ||
        !(await areMadeParents(above, worktreeIdentity)) ||
        (ownership === "owned" && !(await removeEmpty(own)))
      ) {
        kept.push(worktreePath)
        continue
      }
      removed.push(worktreePath)
      for (const [index, parent] of above.entries()) {
        const identity = worktreeParentIdentities?.[index]
        if (identity) parents.set(parent, identity)
      }
    } catch (error) {
      errors.push(asError(error))
      if (stopOnError) return { removed, kept, errors }
    }
  }
  for (const [parent, identity] of [...parents].sort(([a], [b]) => b.length - a.length)) {
    try {
      if ((await ownershipOf(parent, identity)) === "owned") await removeEmpty(parent)
    } catch (error) {
      errors.push(asError(error))
    }
  }
  return { removed, kept, errors }
}

/** `rmdir` refuses a directory that is not empty, and a link. */
export async function removeEmpty(directory: string): Promise<boolean> {
  try {
    await rmdir(directory)
    return true
  } catch (error) {
    const code = codeOf(error)
    if (code === "ENOENT") return true
    if (["ENOTEMPTY", "ENOTDIR", "EEXIST", "EPERM", "EACCES", "EBUSY", "EINVAL", "ELOOP"].includes(code)) return false
    throw error
  }
}

const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)))

const codeOf = (error: unknown): string => (error instanceof Error && "code" in error ? String(error.code) : "")
