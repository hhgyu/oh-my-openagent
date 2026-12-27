import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { applyFactsRecovery } from "../facts/recovery"
import { planFactsMutation } from "../facts/mutation-plan"
import { buildDefaultSeedFiles } from "../seeds"
import { DirtyRepoError } from "./errors"
import { GitMemoryRepo } from "./repo"

const AUTHOR = { agentId: "swap-debris", authorName: "Swap Debris" }
const NOTE = "notes/swap.md"
const CONTENT = "---\ndescription: Swap note\n---\n\ncommitted line\n"
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "swap-debris-"))
  tempDirs.push(dir)
  const repo = new GitMemoryRepo({ dir, agentId: AUTHOR.agentId })
  await repo.init({ seedFiles: buildDefaultSeedFiles() })
  await mkdir(join(dir, "notes"), { recursive: true })
  await writeFile(join(dir, NOTE), CONTENT)
  await repo.commitWrite([NOTE], "add swap note", AUTHOR)
  return { dir, repo }
}

function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid
}

function swapName(dir: string, path: string, kind: "moved-" | "reserved-" | "", pid: number): string {
  const name = path.slice(path.lastIndexOf("/") + 1)
  return join(dir, dirname(path), `.${name}.omo-${kind}${pid}-${randomUUID()}`)
}

async function preserved(dir: string): Promise<string[]> {
  const root = join(dir, ".git", "omo-swap-recovered")
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile())
  return (await Promise.all(files.map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")))).sort()
}

describe("stranded worktree swaps", () => {
  test("#given a dead writer's moved note #when the next write checks the repository #then the note is back byte for byte", async () => {
    // given
    const { dir, repo } = await fixture()
    await rename(join(dir, NOTE), swapName(dir, NOTE, "moved-", deadPid()))

    // when
    await repo.cleanCheck()

    // then
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(CONTENT)
    expect(await repo.status()).toBe("")
  }, 30_000)

  test("#given a moved copy beside a newer target #when settled #then the target is untouched and the copy is preserved", async () => {
    // given
    const { dir, repo } = await fixture()
    await writeFile(swapName(dir, NOTE, "moved-", deadPid()), "older bytes git never saw\n")

    // when
    await repo.cleanCheck()

    // then
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(CONTENT)
    expect(await preserved(dir)).toEqual(["older bytes git never saw\n"])
  }, 30_000)

  test("#given a deletion interrupted with its reservation, claim and temporary #when the memory tool commits #then the write lands", async () => {
    // given
    const { dir, repo } = await fixture()
    const pid = deadPid()
    await rename(join(dir, NOTE), swapName(dir, NOTE, "moved-", pid))
    await mkdir(join(dir, NOTE))
    await writeFile(join(dir, NOTE, ".omo-reservation"), "marker")
    const claim = swapName(dir, NOTE, "reserved-", pid)
    await mkdir(claim)
    await writeFile(join(claim, ".omo-reservation"), "claimed marker")
    await writeFile(swapName(dir, NOTE, "", pid), "half written")
    await writeFile(join(dir, "notes/next.md"), CONTENT)

    // when
    await repo.commitWrite(["notes/next.md"], "add next note", AUTHOR)

    // then
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(CONTENT)
    expect(await repo.status()).toBe("")
    expect(await preserved(dir)).toEqual(["claimed marker", "half written", "marker"])
  }, 30_000)

  test("#given a foreign file claimed from the target path #when settled #then it returns to the target and the older copy is preserved", async () => {
    // given
    const { dir, repo } = await fixture()
    const pid = deadPid()
    await rename(join(dir, NOTE), swapName(dir, NOTE, "moved-", pid))
    await writeFile(swapName(dir, NOTE, "reserved-", pid), "someone else's newer note\n")

    // when
    await expect(repo.cleanCheck()).rejects.toThrow(DirtyRepoError)

    // then
    expect(await readFile(join(dir, NOTE), "utf8")).toBe("someone else's newer note\n")
    expect(await preserved(dir)).toEqual([CONTENT])
  }, 30_000)

  test("#given a swap whose writer is still alive #when a write checks the repository #then nothing is touched", async () => {
    // given
    const { dir, repo } = await fixture()
    const moved = swapName(dir, NOTE, "moved-", process.pid)
    await rename(join(dir, NOTE), moved)

    // when
    await expect(repo.cleanCheck()).rejects.toThrow(DirtyRepoError)

    // then
    expect(await readFile(moved, "utf8")).toBe(CONTENT)
  }, 30_000)

  test("#given facts recovery interrupted between the swap rename and the publish #when it resumes #then it commits", async () => {
    // given
    const { dir, repo } = await fixture()
    const batch = {
      batchId: "11111111-1111-4111-8111-111111111111",
      records: [{ scope: "project" as const, text: "Uses Bun.", date: "2026-08-10" }],
    }
    const recovery = await planFactsMutation(repo, batch, undefined)
    const path = recovery.paths[0]?.path ?? ""
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(swapName(dir, path, "", deadPid()), "half written")

    // when
    const result = await applyFactsRecovery(repo, recovery, 1, AUTHOR)

    // then
    expect(result.outcome).toBe("committed")
    expect(await repo.status()).toBe("")
  }, 30_000)
})
