import { lstat, readFile, unlink } from "@oh-my-opencode/memory-core/fs"
import { basename, join } from "node:path"

import type { ReflectionWorktree } from "@oh-my-opencode/memory-core"

import { childCommitEnvironment } from "./child-credential-env"
import { CHILD_WRITE_CONFINEMENT_FILENAME } from "./child-write-confinement"

const GIT_TIMEOUT_MS = 30_000
const MAX_MESSAGE_CHARS = 16 * 1024

export const CHILD_COMMIT_MESSAGE_FILENAME = "commit-message.txt"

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
 */
export async function commitReflectionChildEdits(
  worktree: ReflectionWorktree,
  input: { readonly runDir: string; readonly agentId: string; readonly kind: "reflection" | "dream" },
): Promise<ChildEditsCommit> {
  if (await gitAdministrationChanged(worktree)) return { status: "untouched" }
  if ((await readOptional(join(input.runDir, CHILD_WRITE_CONFINEMENT_FILENAME))) === null)
    return { status: "untouched" }
  const status = await git(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
  if (status.code !== 0) return failed("git status", status.stderr)
  const paths = porcelainPaths(status.stdout)
  if (paths.length === 0) return { status: "untouched" }
  for (const { path } of paths) {
    const refusal = await unsafeChange(worktree.dir, path)
    if (refusal !== undefined) {
      return { status: "failed", detail: `The child's edits were not committed: ${path} ${refusal}.` }
    }
  }
  const emptied: string[] = []
  for (const { path, isNew } of paths) {
    if ((await settleEdit(join(worktree.dir, path), isNew)) === "emptied") emptied.push(path)
  }
  if (emptied.length > 0) {
    const restored = await git(worktree, ["--literal-pathspecs", "checkout", "-q", "HEAD", "--", ...emptied])
    if (restored.code !== 0) return failed("git checkout", restored.stderr)
  }
  const added = await git(worktree, ["add", "-A", "--", "."])
  if (added.code !== 0) return failed("git add", added.stderr)
  const staged = await git(worktree, ["diff", "--cached", "--quiet"])
  if (staged.code === 0) return { status: "untouched" }
  const message = await childMessage(input.runDir, input.kind)
  const committed = await git(worktree, ["commit", "-q", "-F", "-", "--trailer", `Agent-ID: ${input.agentId}`], message)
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

/** Why this change may not be staged: it must be a deletion or a regular file reached through real folders. */
async function unsafeChange(root: string, path: string): Promise<string | undefined> {
  if (basename(path).toLowerCase() === ".gitattributes") return "would change how git reads memory files"
  const parts = path.split("/").filter(Boolean)
  let current = root
  for (const [index, part] of parts.entries()) {
    if (part.toLowerCase() === ".git") return "is inside git's own files"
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
    // Agent-ID is the parent's to write, and the memory tool's trailer would make the commit hooks skip this commit.
    .filter((line) => !/^(agent-id:|omo-writer:\s*memory-tool)/i.test(line.trim()))
  const message = lines.join("\n").trim()
  return `${message || `chore(${kind}): update memory`}\n`
}

function git(worktree: ReflectionWorktree, argv: readonly string[], stdin?: string) {
  return worktree.exec.run(argv, {
    cwd: worktree.dir,
    timeoutMs: GIT_TIMEOUT_MS,
    env: childCommitEnvironment(process.env),
    ...(stdin === undefined ? {} : { stdin }),
  })
}

function failed(step: string, stderr: string): ChildEditsCommit {
  return { status: "failed", detail: `${step} failed while committing the child's edits: ${stderr.trim()}` }
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}
