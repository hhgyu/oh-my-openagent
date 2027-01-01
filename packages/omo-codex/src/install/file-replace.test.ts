/// <reference types="bun-types" />

import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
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
      const random = spyOn(crypto, "randomUUID")
      random.mockReturnValue("00000000-0000-0000-0000-000000000000")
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

describe("a Windows replacement that cannot be renamed into place", () => {
  function windowsWithoutRename() {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" })
    const rename = spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("EXDEV"), { code: "EXDEV" })
    })
    undo.push(
      () => Object.defineProperty(process, "platform", platform ?? {}),
      () => rename.mockRestore(),
    )
    return rename
  }

  test.each(["the file itself", "a link to it"])(
    "#given a read-only file #when replacing %s fails #then it is still read-only and nothing is left over",
    async (kind) => {
      // given
      const root = await folder()
      const file = join(root, "file")
      await writeFile(file, "old")
      await chmod(file, 0o444)
      undo.push(() => chmod(file, 0o666))
      const target = kind === "a link to it" ? join(root, "link") : file
      if (target !== file) await symlink(file, target)
      const rename = windowsWithoutRename()

      // when
      const replaced = replaceFileWithContent(target, "new")

      // then
      await expect(replaced).rejects.toMatchObject({ code: "EXDEV" })
      // The read-only fallback, a second rename, is for a regular file only.
      expect(rename).toHaveBeenCalledTimes(target === file ? 2 : 1)
      expect((await stat(file)).mode & 0o200).toBe(0)
      expect(await readFile(file, "utf8")).toBe("old")
      expect((await readdir(root)).length).toBe(target === file ? 1 : 2)
    },
  )
})
