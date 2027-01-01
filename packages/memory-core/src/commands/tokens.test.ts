import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { compileMemoryBlockAtRevision } from "../compile/compile"
import { GitMemoryRepo } from "../git"
import { estimateCommittedSystemTokens, estimateSystemTokens } from "./tokens"
import { realpathSync } from "node:fs"
import { removeTree } from "../../../../test-support/remove-tree"

const tempDirs: string[] = []

const note = (body: string, header = "") => `---\ndescription: d\n${header}---\n${body}\n`

async function tempRepo(): Promise<string> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-tokens-")))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
})

describe("estimateSystemTokens", () => {
  test("#given no system directory #when estimated #then the total is zero", async () => {
    // given
    const dir = await tempRepo()

    // when
    const estimate = await estimateSystemTokens(dir)

    // then
    expect(estimate.totalTokens).toBe(0)
    expect(estimate.files).toEqual([])
  })

  test("#given system files including nested paths #when estimated #then tokens are bytes/4 per file sorted by size", async () => {
    // given
    const dir = await tempRepo()
    await mkdir(join(dir, "system", "projects"), { recursive: true })
    await writeFile(join(dir, "system", "persona.md"), note("a".repeat(40)))
    await writeFile(join(dir, "system", "projects", "index.md"), note("b".repeat(6)))
    await writeFile(join(dir, "external", "ignored.md"), "c".repeat(400)).catch(async () => {
      await mkdir(join(dir, "external"), { recursive: true })
      await writeFile(join(dir, "external", "ignored.md"), "c".repeat(400))
    })

    // when
    const estimate = await estimateSystemTokens(dir)

    // then
    expect(estimate.files).toEqual([
      { path: "system/persona.md", bytes: 40, tokens: 10 },
      { path: "system/projects/index.md", bytes: 8, tokens: 2 },
    ])
    expect(estimate.totalBytes).toBe(48)
    expect(estimate.totalTokens).toBe(12)
  })

  test("#given a file whose byte length is not divisible by four #when estimated #then the file rounds up", async () => {
    // given
    const dir = await tempRepo()
    await mkdir(join(dir, "system"), { recursive: true })
    await writeFile(join(dir, "system", "odd.md"), note("abc"))

    // when
    const estimate = await estimateSystemTokens(dir)

    // then
    expect(estimate.files[0]?.tokens).toBe(2)
    expect(estimate.totalTokens).toBe(2)
  })
})

const LEDGER = [
  "- [global] keep the tests <!-- id: 0123456789; by: human; n: 2; status: active -->",
  "<!-- receipts that the prompt never carries -->",
].join("\n")

describe("system size measures the prompt text", () => {
  async function noisyRepo(): Promise<{ dir: string; repo: GitMemoryRepo; head: string }> {
    const dir = await tempRepo()
    const repo = new GitMemoryRepo({ dir, agentId: "omo-tokens" })
    const head = await repo.init({
      seedFiles: [
        { relativePath: "system/persona.md", content: note("persona body", `padding: ${"p".repeat(400)}\n`) },
        { relativePath: "system/old.md", content: note("o".repeat(400), "expires: 2000-01-01\n") },
        { relativePath: "system/agreements.md", content: note(LEDGER) },
      ],
    })
    return { dir, repo, head }
  }

  test("#given frontmatter, an expired note and ledger bookkeeping #when estimated #then only what the prompt carries is counted", async () => {
    // given
    const { dir, repo, head } = await noisyRepo()
    const block = await compileMemoryBlockAtRevision(repo, head, { agentId: "omo-tokens" })

    // when
    const estimate = await estimateSystemTokens(dir)

    // then
    const bytes = new Map(estimate.files.map((file) => [file.path, file.bytes]))
    expect(bytes.get("system/persona.md")).toBe(Buffer.byteLength("persona body"))
    expect(bytes.get("system/old.md")).toBe(0)
    expect(bytes.get("system/agreements.md")).toBeLessThan(block.length)
    expect(bytes.get("system/agreements.md")).toBeGreaterThan(0)
    expect(block).toContain("persona body")
    expect(block).not.toContain("o".repeat(400))
    expect(estimate.totalBytes).toBeLessThan(block.length)
  })

  test("#given a committed tree #when estimated at the revision #then it matches the working tree from one listing and one read", async () => {
    // given
    const { dir, repo, head } = await noisyRepo()
    const calls: string[] = []
    const reads = {
      lsTreeBlobs: (revision?: string) => (calls.push("list"), repo.lsTreeBlobs(revision)),
      readBlobs: (oids: readonly string[]) => (calls.push("read"), repo.readBlobs(oids)),
    }

    // when
    const committed = await estimateCommittedSystemTokens(reads, head)

    // then
    expect(committed.totalTokens).toBe((await estimateSystemTokens(dir)).totalTokens)
    expect(calls).toEqual(["list", "read"])
  })

  test("#given a listed note git cannot read #when estimated at the revision #then it fails instead of sizing it as empty", async () => {
    // given
    const reads = {
      lsTreeBlobs: async () => [{ path: "system/persona.md", oid: "0".repeat(40) }],
      readBlobs: async () => new Map<string, string>(),
    }

    // when / then
    await expect(estimateCommittedSystemTokens(reads, "HEAD")).rejects.toThrow("system/persona.md")
  })

  test("#given system/ cannot be listed #when estimated #then it fails instead of reporting an empty memory", async () => {
    // given
    const dir = await tempRepo()
    await writeFile(join(dir, "system"), "not a directory")

    // when / then
    await expect(estimateSystemTokens(dir)).rejects.toThrow()
  })
})
