import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ensurePrivateDirectory } from "./private-directory"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const posix = process.platform === "win32" ? test.skip : test

posix("#given missing ancestors #when the directory is ensured #then only the leaf is made private", () => {
  // given
  const root = mkdtempSync(join(tmpdir(), "private-directory-"))
  roots.push(root)
  const previous = process.umask(0o002)
  try {
    // when
    ensurePrivateDirectory(join(root, "shared", "rpc"))
  } finally {
    process.umask(previous)
  }
  // then
  expect(statSync(join(root, "shared", "rpc")).mode & 0o777).toBe(0o700)
  expect(statSync(join(root, "shared")).mode & 0o777).toBe(0o775)
})

posix("#given a umask that removes owner read #when the directory is ensured #then the leaf is still 0700", () => {
  // given
  const root = mkdtempSync(join(tmpdir(), "private-directory-"))
  roots.push(root)
  const previous = process.umask(0o577)
  try {
    // when
    ensurePrivateDirectory(join(root, "rpc"))
  } finally {
    process.umask(previous)
  }
  // then
  expect(statSync(join(root, "rpc")).mode & 0o777).toBe(0o700)
})

posix("#given an existing loose directory #when ensured #then its mode is kept", () => {
  // given
  const root = mkdtempSync(join(tmpdir(), "private-directory-"))
  roots.push(root)
  const loose = join(root, "loose")
  mkdirSync(loose, { mode: 0o755 })
  chmodSync(loose, 0o755)
  // when
  ensurePrivateDirectory(loose)
  // then
  expect(statSync(loose).mode & 0o777).toBe(0o755)
})
