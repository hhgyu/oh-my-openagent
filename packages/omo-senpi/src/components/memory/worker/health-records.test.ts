import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { readCompletionRecords } from "./health"

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function publish(dir: string, name: string, runId: string, outcome: string): Promise<void> {
  const staged = join(dir, `${name}.tmp`)
  await writeFile(staged, JSON.stringify({ runId, outcome, finishedAt: "2026-12-01T00:00:00.000Z" }))
  await rename(staged, join(dir, name))
}

describe("readCompletionRecords", () => {
  test("#given records already read #when one is replaced, one removed and one added #then only changed files are read again", async () => {
    // given
    const dir = await mkdtemp(join(tmpdir(), "completion-records-"))
    dirs.push(dir)
    await publish(dir, "a.json", "a", "failed")
    await publish(dir, "b.json", "b", "failed")
    await publish(dir, "c.json", "c", "failed")
    const reads: string[] = []
    const read = async (path: string): Promise<string> => {
      reads.push(basename(path))
      return readFile(path, "utf8")
    }
    await readCompletionRecords(dir, read)
    reads.length = 0

    // when
    await publish(dir, "a.json", "a", "merged")
    await rm(join(dir, "b.json"))
    await publish(dir, "d.json", "d", "no_changes")
    const records = await readCompletionRecords(dir, read)

    // then
    expect(reads.sort()).toEqual(["a.json", "d.json"])
    expect(records?.map((record) => `${record.runId}:${record.outcome}`).sort()).toEqual([
      "a:merged",
      "c:failed",
      "d:no_changes",
    ])
  })

  test("#given a record whose read fails once #when read again unchanged #then it appears", async () => {
    // given
    const dir = await mkdtemp(join(tmpdir(), "completion-records-"))
    dirs.push(dir)
    await publish(dir, "a.json", "a", "merged")
    let failures = 1
    const read = async (path: string): Promise<string> => {
      if (failures-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" })
      return readFile(path, "utf8")
    }
    expect(await readCompletionRecords(dir, read)).toEqual([])

    // when
    const records = await readCompletionRecords(dir, read)

    // then
    expect(records?.map((record) => record.runId)).toEqual(["a"])
  })

  test("#given a directory nobody has read #when two readers start together #then each file is read once and both get it", async () => {
    // given
    const dir = await mkdtemp(join(tmpdir(), "completion-records-"))
    dirs.push(dir)
    await publish(dir, "a.json", "a", "failed")
    await publish(dir, "b.json", "b", "merged")
    const reads: string[] = []
    const read = async (path: string): Promise<string> => {
      reads.push(basename(path))
      return readFile(path, "utf8")
    }

    // when
    const [first, second] = await Promise.all([readCompletionRecords(dir, read), readCompletionRecords(dir, read)])

    // then
    expect(reads.sort()).toEqual(["a.json", "b.json"])
    expect(first?.map((record) => record.runId).sort()).toEqual(["a", "b"])
    expect(second).toEqual(first)
  })

  test("#given an old read still in flight #when it fails after a newer read cached the file #then the newer entry is kept", async () => {
    // given
    const dir = await mkdtemp(join(tmpdir(), "completion-records-"))
    dirs.push(dir)
    await publish(dir, "a.json", "a", "failed")
    let started: () => void = () => {}
    let failOld: (error: Error) => void = () => {}
    const reading = new Promise<void>((resolve) => {
      started = resolve
    })
    const stale = readCompletionRecords(
      dir,
      () =>
        new Promise<string>((_resolve, reject) => {
          failOld = reject
          started()
        }),
    )
    await reading
    await publish(dir, "a.json", "a", "merged")
    const reads: string[] = []
    const read = async (path: string): Promise<string> => {
      reads.push(basename(path))
      return readFile(path, "utf8")
    }
    await readCompletionRecords(dir, read)

    // when
    failOld(new Error("EBUSY"))
    await stale
    await readCompletionRecords(dir, read)

    // then
    expect(reads).toEqual(["a.json"])
  })
})
