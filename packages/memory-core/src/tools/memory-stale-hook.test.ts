import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { GitCommitRejectedError, GitMemoryRepo, useMemoryHookMigration } from "../git"
import { installHooks, migrateMemoryHooks, resolveHooksDir } from "../memfs/hooks"
import { PRE_COMMIT_HOOK_SCRIPT } from "../memfs/hooks-scripts"
import { removeTempDirs, tempDir } from "../memfs/hooks.test-support"
import { runMemoryTool, type MemoryToolParams } from "./memory"
import { runMemoryApplyPatch } from "./memory-apply-patch"

const AUTHOR = { agentId: "agent", authorName: "Memory Test", authorEmail: "agent@omo.local" }
const NOTE = "system/self.md"
const CURRENT_RECEIPT = { sessionId: "s", userTurns: 1, claim: { source: "agent", downgraded: true } } as const
const STALE = PRE_COMMIT_HOOK_SCRIPT.replace(
  /^ALL_KNOWN_KEYS=.*$/m,
  'ALL_KNOWN_KEYS="description read_only limit kind aliases"',
)
const FOREIGN = "#!/bin/sh\nif git diff --cached | grep -q '^+provenance:'; then echo 'no receipts'; exit 1; fi\n"
const EDIT = { command: "str_replace", file_path: NOTE, old_string: "short", new_string: "brief" } as const

let releaseMigration: (() => void) | undefined
beforeEach(() => {
  releaseMigration = useMemoryHookMigration(migrateMemoryHooks)
})
afterEach(async () => {
  releaseMigration?.()
  await removeTempDirs()
})

function write(repo: GitMemoryRepo, params: Omit<MemoryToolParams, "author" | "reason">) {
  return runMemoryTool({
    repo,
    lock: async (_domain, operation) => operation(),
    params: { ...params, reason: `write ${params.command}`, author: AUTHOR },
  })
}

async function repoWithHook(script: string) {
  const repo = new GitMemoryRepo({ dir: await tempDir("omo-stale-memory-hook-"), agentId: AUTHOR.agentId })
  await repo.init({ authorName: AUTHOR.authorName })
  await write(repo, { command: "create", file_path: NOTE, description: "Self", file_text: "Prefers short answers." })
  await installHooks(repo.dir)
  const hook = join(resolveHooksDir(repo.dir), "pre-commit")
  await writeFile(hook, script, { mode: 0o755 })
  return { repo, hook }
}

test("#given an old OmO pre-commit #when a write adds a claim receipt #then it commits with the migrated hook", async () => {
  const { repo, hook } = await repoWithHook(STALE)

  const result = await write(repo, { ...EDIT, provenance: CURRENT_RECEIPT })

  expect(await repo.head()).toBe(result.commit?.sha ?? "commit missing")
  expect(await readFile(join(repo.dir, NOTE), "utf8")).toContain("provenance:")
  expect(await readFile(hook, "utf8")).toBe(PRE_COMMIT_HOOK_SCRIPT)
  expect(await repo.status()).toBe("")
})

test.each(["memory", "memory_apply_patch"] as const)(
  "#given a foreign hook rejects a %s commit #when another note is written #then the refused write rolls back",
  async (tool) => {
    const { repo, hook } = await repoWithHook(FOREIGN)
    const before = await readFile(join(repo.dir, NOTE), "utf8")
    const head = await repo.head()

    const rejected =
      tool === "memory"
        ? write(repo, { ...EDIT, provenance: CURRENT_RECEIPT })
        : runMemoryApplyPatch({
            repo,
            lock: async (_domain, operation) => operation(),
            params: {
              reason: "edit a note with a receipt",
              input: `*** Begin Patch\n*** Update File: ${NOTE}\n@@\n-Prefers short answers.\n+Prefers brief answers.\n*** End Patch`,
              author: AUTHOR,
              provenance: CURRENT_RECEIPT,
            },
          })
    await expect(rejected).rejects.toThrow("Nothing was saved: no receipts")

    expect(await repo.head()).toBe(head)
    expect(await readFile(join(repo.dir, NOTE), "utf8")).toBe(before)
    expect(await repo.status()).toBe("")
    const next = await write(repo, {
      command: "create",
      file_path: "notes/other.md",
      description: "Other",
      file_text: "OK",
    })
    expect(next.commit?.sha).toBeDefined()
    expect(await repo.head()).not.toBe(head)
    expect(await readFile(hook, "utf8")).toBe(FOREIGN)
  },
)

test("#given Git rejects a write and restoration fails #when the tool reports failure #then it names the path and keeps both causes", async () => {
  const { repo } = await repoWithHook(FOREIGN)
  const ioFailure = new Error("fixture restore failure")
  const restore = spyOn(repo, "restorePaths").mockRejectedValue(ioFailure)
  try {
    const result = await write(repo, { ...EDIT, provenance: CURRENT_RECEIPT }).catch((error: unknown) => error)

    expect(result).toBeInstanceOf(Error)
    if (!(result instanceof Error)) throw new Error("expected a failure from the memory tool")
    expect(result.message).toContain(`restore or remove: ${NOTE}`)
    expect(result.cause).toBeInstanceOf(AggregateError)
    if (!(result.cause instanceof AggregateError)) throw new Error("expected both failure causes")
    expect(result.cause.errors).toEqual([expect.any(GitCommitRejectedError), ioFailure])
  } finally {
    restore.mockRestore()
  }
})
