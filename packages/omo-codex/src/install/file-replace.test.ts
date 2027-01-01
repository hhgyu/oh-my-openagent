/// <reference types="bun-types" />

import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as crypto from "node:crypto"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { replaceFileWithContent, replaceFileWithCopy, replaceWithSymlink } from "./file-replace"

const undo: (() => unknown)[] = []
afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step()
})

async function folder(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omo-file-replace-"))
  undo.push(() => rm(root, { recursive: true, force: true }))
  return root
}

describe("the staging name of a replacement", () => {
  test.each([
    ["content", (target: string) => replaceFileWithContent(target, "new")],
    ["a copy", (target: string, source: string) => replaceFileWithCopy(target, source)],
    ["a link", (target: string, source: string) => replaceWithSymlink(target, source)],
  ])(
    "#given an entry already at the random staging name #when %s replaces a file #then the entry and the file stay",
    async (_kind, replace) => {
      // given
      const root = await folder()
      const target = join(root, "target")
      const source = join(root, "source")
      const planted = join(root, ".target.omo-00000000-0000-0000-0000-000000000000")
      await writeFile(target, "old")
      await writeFile(source, "new")
      await writeFile(planted, "theirs")
      const random = spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-0000-0000-000000000000")
      undo.push(() => random.mockRestore())

      // when
      const replaced = replace(target, source)

      // then
      await expect(replaced).rejects.toMatchObject({ code: "EEXIST" })
      expect(await readFile(planted, "utf8")).toBe("theirs")
      expect(await readFile(target, "utf8")).toBe("old")
      expect((await readdir(root)).sort()).toEqual([
        ".target.omo-00000000-0000-0000-0000-000000000000",
        "source",
        "target",
      ])
    },
  )
})
