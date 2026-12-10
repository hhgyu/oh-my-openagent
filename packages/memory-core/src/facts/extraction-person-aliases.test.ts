import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, realpathSync } from "node:fs"
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createNodeGitExec, GitMemoryRepo, type GitExec } from "../git"
import { parseMemoryFile, renderMemoryFile } from "../memfs"
import { parsePeopleCard, type ObservationEntry } from "../people"
import { buildDefaultSeedFiles } from "../seeds"
import { applyFactsBatch, parseFactsExtractionJsonl, type FactsExtractionRecord } from "./extraction"
import { removeTree } from "../../../../test-support/remove-tree"

const AUTHOR = { agentId: "facts-agent", authorName: "Facts Extractor" }
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
})

async function fixture(exec?: GitExec): Promise<{ readonly dir: string; readonly repo: GitMemoryRepo }> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-facts-extraction-")))
  tempDirs.push(dir)
  const repo = new GitMemoryRepo({ dir, agentId: AUTHOR.agentId, ...(exec === undefined ? {} : { exec }) })
  await repo.init({ seedFiles: buildDefaultSeedFiles() })
  return { dir, repo }
}

function project(text = "The project uses Bun."): FactsExtractionRecord {
  return { scope: "project", text, date: "2026-08-10" }
}

function person(text = "Mina prefers concise reviews."): FactsExtractionRecord {
  return {
    scope: "person",
    person: { name: "Mina", aliases: ["Min"] },
    text,
    date: "2026-08-10",
  }
}

function personRecord(
  name: string,
  aliases: readonly string[],
  text: string,
  date = "2026-08-10",
): FactsExtractionRecord {
  return { scope: "person", person: { name, aliases: [...aliases] }, text, date }
}

const PEOPLE = { enabled: true, maxEntries: 40, maxEntryChars: 200 } as const
const PEOPLE_LIMITS = { maxEntries: 40, maxEntryChars: 200 } as const

async function commitPersonCard(
  repo: GitMemoryRepo,
  slug: string,
  name: string,
  aliases: readonly string[],
): Promise<void> {
  await mkdir(join(repo.dir, "people", slug), { recursive: true })
  await writeFile(
    join(repo.dir, "people", slug, "card.md"),
    renderMemoryFile({ description: `Person - ${name}`, kind: "person", aliases }, ""),
    "utf8",
  )
  await repo.commitWrite([`people/${slug}/card.md`], `test: seed ${slug} card`, AUTHOR)
}

async function commitObservations(repo: GitMemoryRepo, slug: string, name: string, body: string): Promise<void> {
  await mkdir(join(repo.dir, "people", slug), { recursive: true })
  await writeFile(
    join(repo.dir, "people", slug, "observations.md"),
    renderMemoryFile({ description: `Observations - ${name}` }, body),
    "utf8",
  )
  await repo.commitWrite([`people/${slug}/observations.md`], `test: seed ${slug} observations`, AUTHOR)
}

async function readExplicitEntries(dir: string, slug: string): Promise<readonly ObservationEntry[]> {
  const memory = parseMemoryFile(await readFile(join(dir, "people", slug, "observations.md"), "utf8"))
  const { card, diagnostics } = parsePeopleCard(memory.body, PEOPLE_LIMITS)
  expect(diagnostics).toEqual([])
  return card.observations?.find((group) => group.section === "Explicit")?.entries ?? []
}

describe("person routing alias resolution", () => {
  test("#given an existing card with a known alias #when a person fact names that alias #then it lands in the card ledger and no new directory appears", async () => {
    // given
    const { dir, repo } = await fixture()
    await commitPersonCard(repo, "mina", "Mina", ["Min"])

    // when
    const result = await applyFactsBatch(
      repo,
      {
        batchId: "44444444-4444-4444-8444-444444444444",
        records: [personRecord("Min", [], "Min is reviewing the memory plan.")],
      },
      AUTHOR,
      { people: PEOPLE },
    )

    // then
    expect(result.outcome).toBe("committed")
    const entries = await readExplicitEntries(dir, "mina")
    expect(entries.map((entry) => entry.content)).toEqual(["Min is reviewing the memory plan."])
    expect(entries[0]?.date).toBe("2026-08-10")
    expect(entries[0]?.n).toBeUndefined()
    expect(await readdir(join(dir, "people"))).toEqual(["mina"])
  }, 30_000)

  test("routes a newly learned alias to the same card in this batch and after reloading it", async () => {
    // given
    const { dir, repo } = await fixture()
    const path = join(dir, "people", "mina", "card.md")
    const body = "IDENTITY: Mina Nguyen\nATTRIBUTE: Maintains the memory plan.\n"
    await mkdir(join(dir, "people", "mina"), { recursive: true })
    await writeFile(
      path,
      renderMemoryFile({ description: "Person - Mina Nguyen", kind: "person", aliases: ["Min"] }, body),
    )
    await repo.commitWrite(["people/mina/card.md"], "test: seed canonical identity", AUTHOR)
    await commitPersonCard(repo, "z-auditor", "Audit Owner", ["Auditor"])

    // when
    await applyFactsBatch(
      repo,
      {
        batchId: "a1111111-1111-4111-8111-111111111111",
        records: [
          personRecord("Mina Nguyen", ["Reviewer", "AUDITOR"], "Mina owns the memory plan."),
          personRecord("Reviewer", [], "Reviewer finished the draft."),
        ],
      },
      AUTHOR,
      { people: PEOPLE },
    )
    await applyFactsBatch(
      repo,
      {
        batchId: "a2222222-2222-4222-8222-222222222222",
        records: [
          personRecord("REVIEWER", [], "Reviewer shared the draft."),
          personRecord("Auditor", [], "Auditor checked the draft."),
        ],
      },
      AUTHOR,
      { people: PEOPLE },
    )

    // then
    expect((await readdir(join(dir, "people"))).sort()).toEqual(["mina", "z-auditor"])
    const saved = parseMemoryFile(await readFile(path, "utf8"))
    expect(saved.frontmatter.description).toBe("Person - Mina Nguyen")
    expect(saved.frontmatter.aliases).toEqual(["Min", "Reviewer"])
    expect(saved.body).toBe(body)
    expect((await readExplicitEntries(dir, "mina")).map((entry) => entry.content)).toEqual([
      "Mina owns the memory plan.",
      "Reviewer finished the draft.",
      "Reviewer shared the draft.",
    ])
    expect((await readExplicitEntries(dir, "z-auditor")).map((entry) => entry.content)).toEqual([
      "Auditor checked the draft.",
    ])
  })

  test("#given two cards whose aliases both match #when resolved #then the longest matching alias wins", async () => {
    // given
    const { dir, repo } = await fixture()
    await commitPersonCard(repo, "mina-kim", "Mina Kim", ["Min"])
    await commitPersonCard(repo, "mina-lee", "Mina Lee", ["Mina"])

    // when
    await applyFactsBatch(
      repo,
      {
        batchId: "55555555-5555-4555-8555-555555555555",
        records: [personRecord("Mina", ["Min"], "Mina reviewed the plan.")],
      },
      AUTHOR,
      { people: PEOPLE },
    )

    // then
    expect((await readExplicitEntries(dir, "mina-lee")).map((entry) => entry.content)).toEqual([
      "Mina reviewed the plan.",
    ])
    expect(
      await readFile(join(dir, "people", "mina-kim", "observations.md"), "utf8").catch(() => undefined),
    ).toBeUndefined()
  }, 30_000)

  test("#given aliases that have equal length after whitespace normalization #when resolved #then the smallest slug wins and the tie is logged", async () => {
    // given
    const { dir, repo } = await fixture()
    await commitPersonCard(repo, "bbb-min", "Min Bbb", ["Min   K"])
    await commitPersonCard(repo, "aaa-min", "Min Aaa", ["Min K"])
    const ties: { alias: string; slugs: readonly string[]; chosen: string }[] = []

    // when
    await applyFactsBatch(
      repo,
      {
        batchId: "66666666-6666-4666-8666-666666666666",
        records: [personRecord("Min K", [], "Min joined the platform guild.")],
      },
      AUTHOR,
      { people: PEOPLE, onAliasTie: (tie) => ties.push(tie) },
    )

    // then
    expect((await readExplicitEntries(dir, "aaa-min")).map((entry) => entry.content)).toEqual([
      "Min joined the platform guild.",
    ])
    expect(ties).toEqual([{ alias: "Min K", slugs: ["aaa-min", "bbb-min"], chosen: "aaa-min" }])
  }, 30_000)

  test.each([
    ["writable", false, ["people/human/observations.md", "system/human.md"], ["Lo", "Reviewer"]],
    ["read-only", true, ["people/human/observations.md"], ["Lo"]],
  ] as const)(
    "routes facts to the %s primary human card without creating another card",
    async (_label, readOnly, paths, aliases) => {
      // given
      const { dir, repo } = await fixture()
      const path = join(dir, "system", "human.md")
      const body = "IDENTITY: Human\n"
      const original = renderMemoryFile(
        { description: "Person - Human", kind: "person", aliases: ["Lo"], ...(readOnly ? { read_only: "true" } : {}) },
        body,
      )
      await writeFile(path, original, "utf8")
      await repo.commitWrite(["system/human.md"], "test: alias the human", AUTHOR)

      // when
      const result = await applyFactsBatch(
        repo,
        {
          batchId: "77777777-7777-4777-8777-777777777777",
          records: [
            personRecord("Lo", ["Reviewer"], "Lo prefers dark themes."),
            personRecord("Reviewer", [], "Reviewer proofread the draft."),
          ],
        },
        AUTHOR,
        { people: PEOPLE },
      )

      // then
      expect(result.outcome).toBe("committed")
      if (result.outcome === "committed") {
        expect(result.affectedPaths).toEqual(paths)
      }
      expect((await readExplicitEntries(dir, "human")).map((entry) => entry.content)).toEqual([
        "Lo prefers dark themes.",
        "Reviewer proofread the draft.",
      ])
      const raw = await readFile(path, "utf8")
      if (readOnly) expect(raw).toBe(original)
      const saved = parseMemoryFile(raw)
      expect(saved.frontmatter.aliases).toEqual(aliases)
      expect(saved.body).toBe(body)
      expect(existsSync(join(dir, "people", "human", "card.md"))).toBe(false)
    },
    30_000,
  )
})
