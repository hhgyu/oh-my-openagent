import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createReflectionWorktree, GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { commitReflectionChildEdits } from "./child-edits-commit"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

test("#given a child that empties a note and an own draft #when its edits are committed #then the note has its text back and no empty file lands (#16207)", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  const base = "---\ndescription: Base\n---\nbase\n"
  await repo.init({ seedFiles: [{ relativePath: "system/[base].md", content: base }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "[base].md"), "")
  await writeFile(join(worktree.dir, "system", "draft.md"), "")

  const result = await commitReflectionChildEdits(worktree, { runDir: root, agentId: "agent-test", kind: "dream" })

  expect(result).toEqual({ status: "untouched" })
  expect(await readFile(join(worktree.dir, "system", "[base].md"), "utf8")).toBe(base)
  expect(existsSync(join(worktree.dir, "system", "draft.md"))).toBe(false)
})
