/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { applyAgentOverride, writeAgentModelReceipts } from "./agent-model-overrides"
import { linkCachedPluginBins } from "./codex-cache-bins"
import {
  restorePreservedModel,
  restorePreservedReasoning,
  restorePreservedServiceTier,
} from "./preserved-agent-settings"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const AGENT = 'model = "bundled"\nmodel_reasoning_effort = "low"\nservice_tier = "flex"\n'

async function folder(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omo-live-writers-"))
  roots.push(root)
  return root
}

/** Runs `change` on an installed file and returns what someone who had it open before, and after, reads. */
async function readers(path: string, change: () => Promise<unknown>) {
  const held = `${path}.held`
  await link(path, held)
  const before = await readFile(path, "utf8")
  await change()
  return { before, held: await readFile(held, "utf8"), after: await readFile(path, "utf8") }
}

describe("a change to an installed file", () => {
  test.each<[string, (path: string) => Promise<unknown>]>([
    [
      "a preserved reasoning effort",
      (path) =>
        restorePreservedReasoning({
          agentName: "mine",
          linkPath: path,
          target: path,
          value: { model: "bundled", effort: "high" },
        }),
    ],
    [
      "a preserved service tier",
      (path) => restorePreservedServiceTier({ linkPath: path, preserved: true, value: "fast" }),
    ],
    ["a preserved model", (path) => restorePreservedModel({ linkPath: path, value: "mine" })],
    ["a configured override", (path) => applyAgentOverride({ linkPath: path, override: { model: "mine" } })],
  ])("#given an agent file #when %s is written #then the old file is replaced, not written into", async (_, change) => {
    const path = join(await folder(), "agent.toml")
    await writeFile(path, AGENT)

    const seen = await readers(path, () => change(path))

    expect(seen.held).toBe(seen.before)
    expect(seen.after).not.toBe(seen.before)
  })

  test("#given model receipts #when they are written again #then the old file is replaced, not written into", async () => {
    const codexHome = await folder()
    await mkdir(join(codexHome, "agents"))
    await writeAgentModelReceipts(codexHome, new Map([["a", { model: "one" }]]))

    const seen = await readers(join(codexHome, "agents", ".lazycodex-agent-models.json"), () =>
      writeAgentModelReceipts(codexHome, new Map([["a", { model: "two" }]])),
    )

    expect(seen.held).toBe(seen.before)
    expect(seen.after).toContain("two")
  })

  test("#given a Windows command shim #when it is linked again #then the old file is replaced, not written into", async () => {
    const root = await folder()
    const binDir = join(root, "bin")
    const install = async (target: string) => {
      await writeFile(join(root, target), "")
      await writeFile(join(root, "package.json"), JSON.stringify({ bin: { "omo-rules": target } }))
      await linkCachedPluginBins({ binDir, pluginRoot: root, platform: "win32" })
    }
    await install("one.js")

    const seen = await readers(join(binDir, "omo-rules.cmd"), () => install("two.js"))

    expect(seen.held).toBe(seen.before)
    expect(seen.after).toContain("two.js")
  })
})
