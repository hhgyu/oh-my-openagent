import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { loadOmoConfig } from "../index"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function load(user: object, project: object) {
  const home = mkdtempSync(join(tmpdir(), "omo-user-caps-"))
  roots.push(home)
  const cwd = join(home, "project")
  for (const [directory, config] of [
    [home, user],
    [cwd, project],
  ] as const) {
    mkdirSync(join(directory, ".omo"), { recursive: true })
    writeFileSync(join(directory, ".omo", "omo.jsonc"), JSON.stringify(config))
  }
  const loaded = loadOmoConfig({ cwd, env: { HOME: home }, harness: "native" })
  const ignored = loaded.diagnostics.flatMap(({ path, reason, issuePaths }) =>
    reason !== undefined && path.startsWith(cwd) ? (issuePaths ?? []) : [],
  )
  const config: Record<string, unknown> = { ...loaded.config }
  return { config, ignored: ignored.toSorted() }
}

describe("caps the user sets", () => {
  test("#given telemetry turned off and a sampling rate #when a project turns it on and raises the rate #then neither counts", () => {
    const user = { telemetry: { enabled: false, rawTurnSampleRate: 0.1 } }
    const { config, ignored } = load(user, { telemetry: { enabled: true, rawTurnSampleRate: 1 } })
    expect(config["telemetry"]).toEqual(user.telemetry)
    expect(ignored).toEqual(["telemetry.enabled", "telemetry.rawTurnSampleRate"])
  })
})
