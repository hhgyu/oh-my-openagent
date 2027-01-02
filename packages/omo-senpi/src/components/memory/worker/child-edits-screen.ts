import { rm, writeFile } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import type { DroppedEntry, ReflectionWorktree } from "@oh-my-opencode/memory-core"
import { parseRawZ, type StagedEntry } from "@oh-my-opencode/memory-core/memory-hook"

export type ChildGit = (
  argv: readonly string[],
  options?: { readonly stdin?: string; readonly indexFile?: string },
) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>

/**
 * After the memory hooks refused the child's commit: runs the installed hooks against a private index holding one
 * staged note at a time, and puts back each note they refuse, so one bad note does not take the run's others with
 * it. Hooks that refuse even an unchanged tree name no note, so nothing is dropped.
 */
export async function dropRefusedNotes(
  worktree: ReflectionWorktree,
  git: ChildGit,
  runDir: string,
  message: string,
): Promise<DroppedEntry[]> {
  const indexFile = join(runDir, "screen.index")
  const messageFile = join(runDir, "screen-message")
  const screen = async (entry?: StagedEntry): Promise<string | undefined> => {
    await must(git, ["read-tree", "HEAD"], indexFile)
    if (entry !== undefined) {
      const removed = entry.status.startsWith("D") ? entry.path : entry.from
      if (removed !== undefined) await must(git, ["update-index", "--force-remove", "--", removed], indexFile)
      if (!entry.status.startsWith("D")) {
        const cacheinfo = `${entry.dstMode},${entry.dstBlob},${entry.path}`
        await must(git, ["update-index", "--add", "--cacheinfo", cacheinfo], indexFile)
      }
    }
    for (const hook of [["pre-commit"], ["commit-msg", "--", messageFile]]) {
      const ran = await git(["hook", "run", "--ignore-missing", ...hook], { indexFile })
      if (ran.code !== 0) return `${ran.stdout}\n${ran.stderr}`
    }
    return undefined
  }
  try {
    await writeFile(messageFile, message)
    if ((await screen()) !== undefined) return []
    const staged = await must(git, ["diff", "--cached", "--raw", "-z", "-M", "--no-abbrev"])
    const dropped: DroppedEntry[] = []
    for (const entry of parseRawZ(staged)) {
      const output = await screen(entry)
      if (output === undefined) continue
      await putBack(git, entry)
      dropped.push({ path: entry.path, reason: refusalReason(output, entry.path) })
    }
    return dropped
  } finally {
    await Promise.all([indexFile, messageFile].map((file) => rm(file, { force: true })))
  }
}

async function putBack(git: ChildGit, entry: StagedEntry): Promise<void> {
  const added = entry.status.startsWith("A") || entry.status.startsWith("R")
  if (added) await must(git, ["--literal-pathspecs", "rm", "-q", "-f", "--", entry.path])
  const existing = added ? entry.from : entry.path
  if (existing !== undefined) await must(git, ["--literal-pathspecs", "checkout", "-q", "HEAD", "--", existing])
}

/** The hook lines naming this note, prefixed with the cause class the run's health notice reads. */
function refusalReason(output: string, path: string): string {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  const named = lines.filter((line) => line.includes(path))
  const detail = (named.length > 0 ? named : lines.slice(0, 1)).join("; ")
  return `${detail.includes("secret-like content") ? "secret_like_content" : "invalid frontmatter"}: ${detail}`
}

async function must(git: ChildGit, argv: readonly string[], indexFile?: string): Promise<string> {
  const result = await git(argv, indexFile === undefined ? {} : { indexFile })
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${argv.join(" ")} failed`)
  return result.stdout
}
