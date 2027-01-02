import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createJsonFileCacheStore } from "./json-file-cache-store"

describe("createJsonFileCacheStore across processes", () => {
  let cacheDir: string

  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "json-file-cache-store-"))
  })

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true })
  })

  const createStore = () =>
    createJsonFileCacheStore<{ models: string[] }>({
      getCacheDir: () => cacheDir,
      filename: "cache.json",
      logPrefix: "test",
      cacheLabel: "Test cache",
      describe: (value) => ({ count: value.models.length }),
    })

  test("#given a reader that already read #when another writer creates or changes the file #then the next read sees it", () => {
    // given
    const reader = createStore()
    const writer = createStore()
    expect(reader.read()).toBeNull()

    // when
    writer.write({ models: ["a"] })
    const afterCreate = reader.read()
    writer.write({ models: ["a", "b"] })
    const afterChange = reader.read()

    // then
    expect(afterCreate).toEqual({ models: ["a"] })
    expect(afterChange).toEqual({ models: ["a", "b"] })
  })
})
