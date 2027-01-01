/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createModelCapabilitiesCacheStore } from "../model-capabilities-cache"
import { CACHE_DIR_NAME } from "../plugin-identity"
import { createRefreshedSnapshotReader } from "./refreshed-snapshot"

const BUNDLED_AT = "2026-07-29T00:00:00.000Z"

function snapshotJson(generatedAt: string, limit: unknown = { output: 4321 }, more: object = {}): string {
  return JSON.stringify({
    generatedAt,
    sourceUrl: "https://models.dev/api.json",
    models: { "model-after-the-build": { id: "model-after-the-build", limit, ...more } },
  })
}

describe("refreshed model capabilities", () => {
  let root = ""
  let cacheDir = ""

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "refreshed-model-capabilities-"))
    cacheDir = join(root, CACHE_DIR_NAME)
    mkdirSync(cacheDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function readerOfFile(content: string | undefined) {
    if (content !== undefined) writeFileSync(join(cacheDir, "model-capabilities.json"), content)
    const logged: string[] = []
    const store = createModelCapabilitiesCacheStore(() => cacheDir)
    const read = createRefreshedSnapshotReader({
      readCache: store.readModelCapabilitiesCache,
      log: (message) => logged.push(message),
    })
    return { read, logged, store }
  }

  it("#given a refreshed file #when capabilities are resolved #then its models are known and the bundled ones still are", () => {
    // given
    writeFileSync(join(cacheDir, "model-capabilities.json"), snapshotJson(new Date().toISOString()))
    const program = `
      const { getModelCapabilities } = await import(${JSON.stringify(join(import.meta.dir, "index.ts"))})
      const read = (modelID) => {
        const { maxOutputTokens, diagnostics } = getModelCapabilities({ providerID: "openai", modelID })
        return { known: maxOutputTokens !== undefined, source: diagnostics.snapshot.source }
      }
      console.log(JSON.stringify([read("model-after-the-build"), read("gpt-5.4")]))
    `

    // when
    const child = Bun.spawnSync([process.execPath, "-e", program], { env: { ...process.env, XDG_CACHE_HOME: root } })

    // then
    expect(child.stderr.toString()).toBe("")
    expect(JSON.parse(child.stdout.toString())).toEqual([
      { known: true, source: "runtime-snapshot" },
      { known: true, source: "bundled-snapshot" },
    ])
  })

  it.each([
    { age: "newer than", generatedAt: "2026-07-30T00:00:00.000Z" },
    { age: "as old as", generatedAt: BUNDLED_AT },
  ])("#given a file $age the bundled list #then it is used", ({ generatedAt }) => {
    const { read, logged } = readerOfFile(snapshotJson(generatedAt))

    expect(read(BUNDLED_AT)?.models["model-after-the-build"]?.limit?.output).toBe(4321)
    expect(logged).toEqual([])
  })

  it("#given a file with the lower output limit of one provider #then that limit is kept", () => {
    const { read } = readerOfFile(snapshotJson(BUNDLED_AT, undefined, { lowerOutputLimits: { small: 1234 } }))

    expect(read(BUNDLED_AT)?.models["model-after-the-build"]?.lowerOutputLimits).toEqual({ small: 1234 })
  })

  it.each([
    { state: "older than the bundled list", content: snapshotJson("2026-07-28T00:00:00.000Z") },
    { state: "without a readable date", content: snapshotJson("yesterday") },
    { state: "without models", content: JSON.stringify({ generatedAt: BUNDLED_AT, sourceUrl: "x", models: [] }) },
    { state: "with a limit that is no number", content: snapshotJson(BUNDLED_AT, { output: "4321" }) },
  ])("#given a file $state #then it is ignored and logged once", ({ content }) => {
    const { read, logged } = readerOfFile(content)

    expect([read(BUNDLED_AT), read(BUNDLED_AT)]).toEqual([undefined, undefined])
    expect(logged).toHaveLength(1)
  })

  it.each([
    { state: "missing", content: undefined },
    { state: "cut off", content: snapshotJson(BUNDLED_AT).slice(0, 80) },
  ])("#given a $state file #then it is ignored until a refresh replaces it", ({ content }) => {
    const { read, store } = readerOfFile(content)
    expect(read(BUNDLED_AT)).toBeUndefined()

    store.writeModelCapabilitiesCache(JSON.parse(snapshotJson(BUNDLED_AT)))

    expect(read(BUNDLED_AT)?.models["model-after-the-build"]?.limit?.output).toBe(4321)
  })
})
