import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import {
  cleanupLinkFixtures,
  commitAll,
  git,
  LINK_TEST_TIMEOUT_MS,
  linkFixture,
  note,
  put,
  read,
} from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"

setDefaultTimeout(LINK_TEST_TIMEOUT_MS)
afterEach(cleanupLinkFixtures)

const PINNED = "---\ndescription: Pinned\nread_only: true\n---\n\nKeep the door locked.\n"
const FACTS = "notes/facts/2026-12.md"
const NEW = { "reference/new.md": note("New", "A new fact.\n") }

async function run(kind: "reflection" | "dream", before: Record<string, string>, after: Record<string, string | null>) {
  const worktree = await linkFixture(before)
  for (const [path, content] of Object.entries({ ...after, ...NEW })) {
    if (content === null) await git(worktree.dir, "rm", "-q", "--", path)
    else await put(worktree.dir, path, content)
  }
  await commitAll(worktree.dir, "chore: update memory")
  const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec, { kind })
  if (result.status !== "valid") throw new Error(JSON.stringify(result))
  return { worktree, result, putBack: result.dropped?.map((entry) => entry.path) ?? [] }
}

describe("existing notes a run may not change", () => {
  test.each([
    ["reflection", "edits", `${PINNED}A line more.\n`],
    ["reflection", "deletes", null],
    ["reflection", "unlocks", PINNED.replace("read_only: true\n", "")],
    ["dream", "edits", `${PINNED}A line more.\n`],
    ["dream", "deletes", null],
  ] as const)(
    "#given a read-only note in any folder #when a %s %s it #then it stays and the rest lands",
    async (kind, _, text) => {
      const { worktree, result, putBack } = await run(kind, { "notes/pinned.md": PINNED }, { "notes/pinned.md": text })

      expect(putBack).toEqual(["notes/pinned.md"])
      expect(result.changedPaths).toEqual(["reference/new.md"])
      expect(await read(worktree.dir, "notes/pinned.md")).toBe(PINNED)
    },
  )

  test.each(["reflection", "dream"] as const)(
    "#given a short note #when a %s empties it #then it stays",
    async (kind) => {
      const text = note("Short", "One line.\n")
      const { worktree, putBack } = await run(kind, { "notes/short.md": text }, { "notes/short.md": "" })

      expect(putBack).toEqual(["notes/short.md"])
      expect(await read(worktree.dir, "notes/short.md")).toBe(text)
    },
  )

  test("#given a fact note #when a reflection adds a line and a month of its own #then both are left out", async () => {
    const text = note("Facts", "- [2026-12-01] One.\n")
    const { putBack } = await run(
      "reflection",
      { [FACTS]: text },
      { [FACTS]: `${text}- [2026-12-02] Two.\n`, "notes/facts/2027-01.md": text },
    )

    expect(putBack).toEqual([FACTS, "notes/facts/2027-01.md"])
  })

  test("#given a fact note #when a dream adds a line #then it lands", async () => {
    const text = note("Facts", "- [2026-12-01] One.\n")
    const { putBack, result } = await run("dream", { [FACTS]: text }, { [FACTS]: `${text}- [2026-12-02] Two.\n` })

    expect(putBack).toEqual([])
    expect(result.changedPaths).toEqual([FACTS, "reference/new.md"])
  })
})
