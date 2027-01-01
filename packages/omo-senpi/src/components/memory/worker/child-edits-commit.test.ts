import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createReflectionWorktree, GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { CHILD_COMMIT_MESSAGE_FILENAME, commitReflectionChildEdits } from "./child-edits-commit"
import { CHILD_CONFINEMENT_LOADED_FILENAME, CHILD_WRITE_CONFINEMENT_FILENAME } from "./child-write-confinement"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

/** The run directory of a child whose guard was in force. */
async function guardedRunDir(root: string): Promise<string> {
  await writeFile(join(root, CHILD_CONFINEMENT_LOADED_FILENAME), "")
  return root
}

test("#given a child that empties a note and an own draft #when its edits are committed #then the note has its text back and no empty file lands (#16207)", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  const base = "---\ndescription: Base\n---\nbase\n"
  await repo.init({ seedFiles: [{ relativePath: "system/[base].md", content: base }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "[base].md"), "")
  await writeFile(join(worktree.dir, "system", "draft.md"), "")

  const result = await commitReflectionChildEdits(worktree, {
    runDir: await guardedRunDir(root),
    agentId: "agent-test",
    kind: "dream",
  })

  expect(result).toEqual({ status: "untouched" })
  expect(await readFile(join(worktree.dir, "system", "[base].md"), "utf8")).toBe(base)
  expect(existsSync(join(worktree.dir, "system", "draft.md"))).toBe(false)
})

test("#given a child whose guard was never in force #when its edits would be committed #then none is kept and the run fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({ seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "brief.md"), "---\ndescription: Brief\n---\nlearned\n")
  await writeFile(join(root, CHILD_WRITE_CONFINEMENT_FILENAME), "")

  const result = await commitReflectionChildEdits(worktree, {
    runDir: root,
    agentId: "agent-test",
    kind: "reflection",
  })

  expect(result.status).toBe("failed")
  const head = await worktree.exec.run(["rev-parse", "HEAD"], { cwd: worktree.dir, timeoutMs: 30_000 })
  expect(head.stdout.trim()).toBe(worktree.baseSha)
})

test("#given a run launched before the parent committed, whose child committed its own work #when it is finalized after the upgrade #then the commit is left for the completion gate", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({ seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  const git = (argv: readonly string[]) => worktree.exec.run(argv, { cwd: worktree.dir, timeoutMs: 30_000 })
  await writeFile(join(worktree.dir, "system", "brief.md"), "---\ndescription: Brief\n---\nlearned\n")
  await git(["add", "-A"])
  await git(["commit", "-q", "-m", "chore(reflection): update memory"])
  const own = (await git(["rev-parse", "HEAD"])).stdout

  const result = await commitReflectionChildEdits(worktree, {
    runDir: root,
    agentId: "agent-test",
    kind: "reflection",
  })

  expect(result).toEqual({ status: "untouched" })
  expect((await git(["rev-parse", "HEAD"])).stdout).toBe(own)
  expect(own.trim()).not.toBe(worktree.baseSha)
})

test("#given a child message that claims the memory tool wrote it #when its edits are committed #then the claim is dropped, so the commit hooks still check it", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({ seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "brief.md"), "---\ndescription: Brief\n---\nlearned\n")
  const runDir = await guardedRunDir(root)
  await writeFile(
    join(runDir, CHILD_COMMIT_MESSAGE_FILENAME),
    "chore(dream): tidy\n\nOmo-Writer: dream\nOmo-Writer: memory-tool\n",
  )

  const result = await commitReflectionChildEdits(worktree, { runDir, agentId: "agent-test", kind: "dream" })

  expect(result).toEqual({ status: "committed" })
  const body = await worktree.exec.run(["log", "-1", "--format=%B"], { cwd: worktree.dir, timeoutMs: 30_000 })
  expect(body.stdout).toContain("Omo-Writer: dream")
  expect(body.stdout).not.toContain("Omo-Writer: memory-tool")
})
