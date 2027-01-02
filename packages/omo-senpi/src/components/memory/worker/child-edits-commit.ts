import { lstat, readdir, readFile, rm, unlink, writeFile } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import { droppedTrailerLine, type DroppedEntry, type ReflectionWorktree } from "@oh-my-opencode/memory-core"

import { childCommitEnvironment } from "./child-credential-env"
import { dropRefusedNotes, type ChildGit } from "./child-edits-screen"
import { CHILD_WRITE_CONFINEMENT_FILENAME, GIT_OWN_NAME } from "./child-write-confinement"

const GIT_TIMEOUT_MS = 30_000
const MAX_MESSAGE_CHARS = 16 * 1024

export const CHILD_COMMIT_MESSAGE_FILENAME = "commit-message.txt"
/** A run directory holding this file keeps its worktree: the child's edits in it could not be committed. */
export const KEPT_WORKTREE_FILENAME = "worktree-kept"
const GIT_OWN_FILE = "is one of git's own files, which a run may not add or change"
const HARNESS_TRAILER = /^(agent-id|omo-(?!provenance-stripped\s*:|writer\s*:\s*dream$)[a-z0-9-]*)\s*:/i

export type ChildEditsCommit =
  { readonly status: "untouched" | "committed" } | { readonly status: "failed"; readonly detail: string }

/**
 * A reflection or dream child runs with file tools only (#16172): no shell, so no git. The parent stages and
 * commits what it left in its worktree before the completion gate validates the run. An emptied file is never a deletion
 * (#16207): an existing one gets its text back, a new one is left out. The message is the child's; the Agent-ID trailer is the
 * parent's to state. A clean worktree, or one whose git administration files the child changed, is left untouched
 * so the completion gate decides it: no git command runs against a tampered worktree. So is a run launched before
 * the parent committed, which an upgrade can leave pending: it has no guard script and its child committed itself.
 * The text is the child's, so every change is checked before anything is staged, and git runs with no external
 * filter (the reflection worktree's git) and a minimal environment.
 * A note the memory hooks refuse is left out and named in the commit; if they still refuse, the worktree is kept.
 */
export async function commitReflectionChildEdits(
  worktree: ReflectionWorktree,
  input: { readonly runDir: string; readonly agentId: string; readonly kind: "reflection" | "dream" },
): Promise<ChildEditsCommit> {
  if (await gitAdministrationChanged(worktree)) return { status: "untouched" }
  if ((await readOptional(join(input.runDir, CHILD_WRITE_CONFINEMENT_FILENAME))) === null)
    return { status: "untouched" }
  await rm(join(input.runDir, KEPT_WORKTREE_FILENAME), { force: true })
  const git = childGit(worktree)
  const failed = (step: string, stderr: string) => keepWorktree(worktree, input.runDir, step, stderr)
  const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])
  if (status.code !== 0) return failed("git status", status.stderr)
  const paths = porcelainPaths(status.stdout)
  const refused = (path: string, reason: string): ChildEditsCommit => ({
    status: "failed",
    detail: `The child's edits were not committed: ${path} ${reason}.`,
  })
  for (const { path } of paths) {
    const reason = await unsafeChange(worktree.dir, path)
    if (reason !== undefined) return refused(path, reason)
  }
  // `git status` leaves ignored files out, and git still obeys an ignored .gitattributes: look on disk too.
  const gitNamed = await gitNamedFiles(worktree.dir)
  if (gitNamed.length > 0) {
    const tracked = await git(["ls-files", "-z"])
    if (tracked.code !== 0) return failed("git ls-files", tracked.stderr)
    const known = new Set(tracked.stdout.split("\0"))
    const added = gitNamed.find((path) => !known.has(path))
    if (added !== undefined) return refused(added, GIT_OWN_FILE)
  }
  if (paths.length === 0) return { status: "untouched" }
  const emptied: string[] = []
  for (const { path, isNew } of paths) {
    if ((await settleEdit(join(worktree.dir, path), isNew)) === "emptied") emptied.push(path)
  }
  if (emptied.length > 0) {
    const restored = await git(["--literal-pathspecs", "checkout", "-q", "HEAD", "--", ...emptied])
    if (restored.code !== 0) return failed("git checkout", restored.stderr)
  }
  const added = await git(["add", "-A", "--", "."])
  if (added.code !== 0) return failed("git add", added.stderr)
  const staged = await git(["diff", "--cached", "--quiet"])
  if (staged.code === 0) return { status: "untouched" }
  const message = await childMessage(input.runDir, input.kind)
  const commit = (dropped: readonly DroppedEntry[]) => {
    const trailers = [`Agent-ID: ${input.agentId}`, ...dropped.map(droppedTrailerLine)]
    // A run whose every note was refused still commits, so the completion gate reports what was left out.
    const empty = dropped.length > 0 ? ["--allow-empty"] : []
    const argv = ["commit", "-q", ...empty, "-F", "-", ...trailers.flatMap((trailer) => ["--trailer", trailer])]
    return git(argv, { stdin: message })
  }
  let committed = await commit([])
  if (committed.code !== 0) {
    const dropped = await dropRefusedNotes(worktree, git, input.runDir, message)
    if (dropped.length > 0) committed = await commit(dropped)
  }
  if (committed.code !== 0) return failed("git commit", committed.stderr || committed.stdout)
  return { status: "committed" }
}

async function gitAdministrationChanged(worktree: ReflectionWorktree): Promise<boolean> {
  const [gitFile, commonConfig] = await Promise.all([
    readOptional(worktree.gitFilePath),
    readOptional(worktree.commonConfigPath),
  ])
  return gitFile !== worktree.gitFileSnapshot || commonConfig !== worktree.commonConfigSnapshot
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

function porcelainPaths(stdout: string): { readonly path: string; readonly isNew: boolean }[] {
  const fields = stdout.split("\0")
  const paths: { path: string; isNew: boolean }[] = []
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? ""
    if (field.length < 4) continue
    paths.push({ path: field.slice(3), isNew: field.startsWith("??") })
    // A rename or copy entry carries its source path as the next field.
    if (field[0] === "R" || field[0] === "C") index += 1
  }
  return paths
}

/** Every file in the worktree under a name git keeps for itself, bar the worktree's own `.git` file. */
async function gitNamedFiles(root: string, folder = "", inside = false): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
    const path = folder === "" ? entry.name : `${folder}/${entry.name}`
    if (path === ".git") continue
    const named = inside || GIT_OWN_NAME.test(entry.name)
    if (entry.isDirectory()) found.push(...(await gitNamedFiles(root, path, named)))
    else if (named) found.push(path)
  }
  return found
}

/** Why this change may not be staged: it must be a deletion or a regular file reached through real folders. */
async function unsafeChange(root: string, path: string): Promise<string | undefined> {
  const parts = path.split("/").filter(Boolean)
  if (parts.some((part) => GIT_OWN_NAME.test(part))) return GIT_OWN_FILE
  let current = root
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    try {
      const stats = await lstat(current)
      if (stats.isSymbolicLink()) return "is or lies behind a link"
      if (index === parts.length - 1 && !stats.isFile()) return "is not a regular file"
    } catch (error) {
      if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") throw error
      return undefined
    }
  }
  return undefined
}

async function settleEdit(file: string, isNew: boolean): Promise<"kept" | "emptied"> {
  try {
    const stats = await lstat(file)
    if (!stats.isFile()) return "kept"
    if (stats.size === 0) {
      if (!isNew) return "emptied"
      await unlink(file)
    }
    return "kept"
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
  return "kept"
}

async function childMessage(runDir: string, kind: "reflection" | "dream"): Promise<string> {
  let written = ""
  try {
    written = await readFile(join(runDir, CHILD_COMMIT_MESSAGE_FILENAME), "utf8")
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
  const lines = written
    .slice(0, MAX_MESSAGE_CHARS)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    // Agent-ID and the Omo-* trailers are the harness's to write: the completion gate, the run merge and the commit
    // hooks believe them. The personas ask the child for two, which stay.
    .filter((line) => !HARNESS_TRAILER.test(line.trim()))
  const message = lines.join("\n").trim()
  return `${message || `chore(${kind}): update memory`}\n`
}

function childGit(worktree: ReflectionWorktree): ChildGit {
  return (argv, options = {}) =>
    worktree.exec.run(argv, {
      cwd: worktree.dir,
      timeoutMs: GIT_TIMEOUT_MS,
      env: childCommitEnvironment(process.env),
      ...options,
    })
}

async function keepWorktree(
  worktree: ReflectionWorktree,
  runDir: string,
  step: string,
  stderr: string,
): Promise<ChildEditsCommit> {
  const detail = `${step} failed while committing the child's edits: ${stderr.trim()}. The worktree is kept at ${worktree.dir}.`
  await writeFile(join(runDir, KEPT_WORKTREE_FILENAME), `${detail}\n`)
  return { status: "failed", detail }
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}
