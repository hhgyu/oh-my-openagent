import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { createNodeGitExec } from "@oh-my-opencode/memory-core"

import { finalizeRecordedOutcome } from "./run-finalization"
import { cleanupFinalizationFixtures, finalizationFixture } from "./run-finalization.test-support"

const exec = createNodeGitExec()
const NOTE = "system/guide.md"
const LONG = `---\ndescription: Guide\n---\n${Array.from({ length: 20 }, (_, index) => `- Release step ${index} needs its own check.\n`).join("")}`

afterEach(cleanupFinalizationFixtures)

async function git(dir: string, ...argv: string[]): Promise<void> {
  const result = await exec.run(argv, { cwd: dir, timeoutMs: 30_000 })
  if (result.code !== 0) throw new Error(result.stderr)
}

test("#given a reflection that cuts a long note and adds another #when its outcome finalizes #then the addition lands, the note keeps its text and the detail names it", async () => {
  // given
  const item = await finalizationFixture(false, undefined, { [NOTE]: LONG })
  await writeFile(join(item.worktree.dir, NOTE), "---\ndescription: Guide\n---\nShortened.\n")
  await git(
    item.worktree.dir,
    ...["-c", "user.email=fixture@example.com", "-c", "user.name=fixture", "commit", "-qam", "chore(reflection): trim"],
  )

  // when
  const result = await finalizeRecordedOutcome(
    {
      identity: item.identity,
      reservation: item.store,
      now: () => Date.parse("2026-08-11T10:01:00.000Z"),
      withWriterLock: async (operation) => operation(),
    },
    item.runDir,
    item.ledger,
  )

  // then
  expect(result).toMatchObject({ outcome: "merged", detail: expect.stringContaining(NOTE) })
  expect(await readFile(join(item.identity.paths.repo, NOTE), "utf8")).toBe(LONG)
  expect(await readFile(join(item.identity.paths.repo, "system/learned.md"), "utf8")).toContain("learned")
}, 30_000)
