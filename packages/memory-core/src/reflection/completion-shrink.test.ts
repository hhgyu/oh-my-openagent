import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { symlinkSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import type { GitExec } from "../git"
import {
  cleanupLinkFixtures,
  commitAll,
  git,
  INVALID,
  LINK_TEST_TIMEOUT_MS,
  linkFixture,
  note,
  put,
  read,
} from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"

setDefaultTimeout(LINK_TEST_TIMEOUT_MS)
afterEach(cleanupLinkFixtures)

const GUIDE = "reference/guide.md"
const steps = (count: number, name = "step"): string[] =>
  Array.from({ length: count }, (_, index) => `- The ${name} number ${index} of the release needs its own check.`)
const body = (lines: readonly string[]): string => note("Release guide", `${lines.join("\n")}\n`)
const LONG = body(steps(20))
const CUT = body(["The guide was shortened."])

/** One reflection commit on `before`, screened; null deletes a note. */
async function reflect(before: Record<string, string>, after: Record<string, string | null>) {
  const worktree = await linkFixture(before)
  for (const [path, content] of Object.entries(after)) {
    if (content === null) await git(worktree.dir, "rm", "-q", "--", path)
    else await put(worktree.dir, path, content)
  }
  await commitAll(worktree.dir, "chore(reflection): update memory")
  const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec)
  return {
    worktree,
    result,
    putBack: ("dropped" in result ? (result.dropped ?? []) : []).map((entry) => entry.path).sort(),
  }
}

describe("a reflection that cuts a note down", () => {
  test("#given a long note #when the run overwrites it with one line #then the old text is back, the rest lands and the report names the note", async () => {
    const { worktree, result, putBack } = await reflect(
      { [GUIDE]: LONG },
      { [GUIDE]: CUT, "reference/new.md": note("New", "A new fact.\n") },
    )

    expect(result).toMatchObject({ status: "valid", changedPaths: ["reference/new.md"] })
    expect(putBack).toEqual([GUIDE])
    expect(await read(worktree.dir, GUIDE)).toBe(LONG)
    expect(await validateCompletion(worktree, worktree.baseSha, worktree.exec)).toEqual(result)
  })

  test("#given a long note #when the run puts unrelated text of the same length in its place #then the old text is back", async () => {
    const other = Array.from({ length: 20 }, (_, index) => `- Weather report ${index * 31}: sunshine, wind, clouds.`)
    const { putBack } = await reflect({ [GUIDE]: LONG }, { [GUIDE]: body(other) })

    expect(putBack).toEqual([GUIDE])
  })

  test("#given notes under every folder #when the run cuts one in each #then each is back", async () => {
    const paths = ["TODO.md", "notes/trip.md", "people/ann/card.md", "skills/build/SKILL.md", "system/rules.md"]
    const { putBack } = await reflect(
      Object.fromEntries(paths.map((path) => [path, LONG])),
      Object.fromEntries(paths.map((path) => [path, CUT])),
    )

    expect(putBack).toEqual(paths)
  })

  test("#given a text moved into a note the screen refuses #when that note is left out #then the source of the move is back", async () => {
    const { putBack } = await reflect(
      { [GUIDE]: LONG },
      { [GUIDE]: CUT, "reference/steps.md": note(INVALID, `${steps(20).join("\n")}\n`) },
    )

    expect(putBack).toEqual([GUIDE, "reference/steps.md"])
  })

  test("#given a text moved into a note that is itself cut down #then both notes are back", async () => {
    const own = body(steps(20, "stage"))
    const { putBack } = await reflect(
      { [GUIDE]: LONG, "reference/stages.md": own },
      { [GUIDE]: CUT, "reference/stages.md": LONG },
    )

    expect(putBack).toEqual([GUIDE, "reference/stages.md"])
  })

  test.skipIf(process.platform === "win32")(
    "#given a long note #when the run puts a symlink in its place #then the old text is back",
    async () => {
      const worktree = await linkFixture({ [GUIDE]: LONG })
      await rm(join(worktree.dir, GUIDE))
      symlinkSync("nowhere.md", join(worktree.dir, GUIDE))
      await commitAll(worktree.dir, "chore(reflection): link")

      const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec)

      expect(result).toMatchObject({ status: "no_changes", dropped: [{ path: GUIDE }] })
      expect(await read(worktree.dir, GUIDE)).toBe(LONG)
    },
  )
})

describe("a reflection change that lands", () => {
  test.each([
    ["moves most of a note to another one", { [GUIDE]: CUT, "reference/steps.md": LONG }],
    ["deletes a note", { [GUIDE]: null }],
    ["drops less than half of a note", { [GUIDE]: body(steps(20).slice(0, 12)) }],
    ["rewords every line", { [GUIDE]: body(steps(20).map((line) => line.replace("needs", "always needs"))) }],
  ])(
    "#given a long note #when the run %s #then nothing is put back",
    async (_, after: Record<string, string | null>) => {
      const { result, putBack } = await reflect({ [GUIDE]: LONG }, after)

      expect(putBack).toEqual([])
      expect(result).toMatchObject({ status: "valid", changedPaths: Object.keys(after).sort() })
    },
  )

  test("#given a short note #when the run replaces it #then nothing is put back", async () => {
    const { putBack } = await reflect(
      { [GUIDE]: note("City", "Lives in Berlin.\n") },
      { [GUIDE]: note("City", "Moved to Hamburg in May 2026.\n") },
    )

    expect(putBack).toEqual([])
  })
})

test("#given a cut note whose texts git cannot read #when checked #then the run fails instead of landing", async () => {
  const worktree = await linkFixture({ [GUIDE]: LONG })
  await put(worktree.dir, GUIDE, CUT)
  await commitAll(worktree.dir, "chore(reflection): update memory")
  const unreadable: GitExec = {
    run: async (argv, options) => {
      if (argv.join(" ") !== "cat-file --batch") return worktree.exec.run(argv, options)
      const ids = String(options.stdin ?? "")
        .split("\n")
        .filter(Boolean)
      const stdoutBytes = Buffer.from(ids.map((id) => `${id} missing\n`).join(""))
      return { code: 0, stdout: stdoutBytes.toString(), stderr: "", stdoutBytes }
    },
  }

  const result = await validateCompletion(worktree, worktree.baseSha, unreadable)

  expect(result.status).toBe("failed")
})
