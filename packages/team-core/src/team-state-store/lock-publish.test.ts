/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { publishLockRecord } from "./lock-publish"
import { buildLockRecord, isLockRecordStale } from "./lock-record"

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function lockPath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omo-lock-publish-"))
  roots.push(root)
  return join(root, "lock")
}

const refuse = (code: string) => async () => {
  throw Object.assign(new Error("refused"), { code })
}

describe("publishLockRecord", () => {
  for (const code of ["EPERM", "ENOTSUP", "EACCES"]) {
    test(`#given a file system that refuses hard links with ${code} #when two holders publish #then only the first gets the lock`, async () => {
      const path = await lockPath()
      const first = await buildLockRecord("first")

      expect(await publishLockRecord(path, first, { link: refuse(code) })).toBe(true)
      expect(await publishLockRecord(path, await buildLockRecord("second"), { link: refuse(code) })).toBe(false)

      expect(await readFile(path, "utf8")).toBe(first)
      expect(await readdir(join(path, ".."))).toEqual(["lock"])
    })
  }

  test("#given no hard links and a stalled record write #when another holder replaced the torn lock #then the first does not get it", async () => {
    const path = await lockPath()
    const successor = await buildLockRecord("successor")
    let writes = 0

    const published = await publishLockRecord(path, await buildLockRecord("stalled"), {
      link: refuse("EPERM"),
      beforeRecordWrite: async () => {
        writes += 1
        if (writes < 2) return
        await rename(path, `${path}.reclaimed`)
        await writeFile(path, successor)
      },
    })

    expect(published).toBe(false)
    expect(await readFile(path, "utf8")).toBe(successor)
  })

  test("#given no hard links #when the created lock cannot be read back but is still there #then the holder gets it", async () => {
    const path = await lockPath()
    const record = await buildLockRecord("me")

    expect(await publishLockRecord(path, record, { link: refuse("EPERM"), readFile: refuse("EIO") })).toBe(true)

    expect(await readFile(path, "utf8")).toBe(record)
  })

  test("#given no hard links #when the record write fails after another holder replaced the lock #then that lock stays", async () => {
    const path = await lockPath()
    const successor = await buildLockRecord("successor")
    let writes = 0

    const published = publishLockRecord(path, await buildLockRecord("stalled"), {
      link: refuse("EPERM"),
      beforeRecordWrite: async () => {
        writes += 1
        if (writes < 2) return
        await rename(path, `${path}.reclaimed`)
        await writeFile(path, successor)
        throw new Error("write failed")
      },
    })

    await expect(published).rejects.toThrow("write failed")
    expect(await readFile(path, "utf8")).toBe(successor)
  })

  test("#given no hard links #when neither the lock nor its file can be checked #then the holder gets the lock it wrote", async () => {
    const path = await lockPath()
    const probe = refuse("EBUSY")

    expect(
      await publishLockRecord(path, await buildLockRecord("me"), {
        link: refuse("EPERM"),
        readFile: probe,
        stat: probe,
      }),
    ).toBe(true)
  })

  test("#given a failed write whose file cannot be removed #when this process looks at the record #then it counts as released", async () => {
    const path = await lockPath()
    const record = await buildLockRecord("me")
    let writes = 0
    const openLate: typeof open = async (...args) => {
      const handle = await open(...args)
      writes += 1
      if (writes < 2) return handle
      const close = handle.close.bind(handle)
      handle.close = async () => {
        await close()
        throw Object.assign(new Error("close failed"), { code: "EIO" })
      }
      return handle
    }

    await expect(
      publishLockRecord(path, record, { link: refuse("EPERM"), open: openLate, unlink: refuse("EBUSY") }),
    ).rejects.toThrow("close failed")

    expect(await readFile(path, "utf8")).toBe(record)
    expect(await isLockRecordStale({ content: record, modifiedAtEpochMs: Date.now() }, 300_000)).toBe(true)
  })

  test("#given another holder #when writing the record fails #then the error is reported instead of contention", async () => {
    const path = await lockPath()
    await writeFile(path, "held")
    const openFailing: typeof open = async (...args) => {
      const handle = await open(...args)
      handle.writeFile = refuse("EPERM")
      return handle
    }

    await expect(publishLockRecord(path, await buildLockRecord("me"), { open: openFailing })).rejects.toThrow("refused")

    expect(await readdir(join(path, ".."))).toEqual(["lock"])
  })
})
