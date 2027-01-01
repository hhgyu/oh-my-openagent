import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { loadOmoConfig, resolveLimitedOmoConfigView } from "../index"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function load(user: object, project: object, harness: "native" | "opencode" = "native") {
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
  const loaded = loadOmoConfig({ cwd, env: { HOME: home }, harness })
  // The OpenCode editions read their own block from the view, not from the schema-checked config.
  const result = harness === "opencode" ? resolveLimitedOmoConfigView({ layers: loaded.layers, harness }) : undefined
  const ignored = (result?.ignored ?? loaded.diagnostics).flatMap(({ path, reason, issuePaths }) =>
    reason !== undefined && path.startsWith(cwd) ? (issuePaths ?? []) : [],
  )
  const config: Record<string, unknown> = { ...(result?.config ?? loaded.config) }
  return { config, ignored: ignored.toSorted() }
}

describe("caps the user sets", () => {
  test("#given telemetry turned off and a sampling rate #when a project turns it on and raises the rate #then neither counts", () => {
    const user = { telemetry: { enabled: false, rawTurnSampleRate: 0.1 } }
    const { config, ignored } = load(user, { telemetry: { enabled: true, rawTurnSampleRate: 1 } })
    expect(config["telemetry"]).toEqual(user.telemetry)
    expect(ignored).toEqual(["telemetry.enabled", "telemetry.rawTurnSampleRate"])
  })

  test("#given a user without those settings #when a project sets them #then they count as before", () => {
    const project = {
      telemetry: { enabled: true, rawTurnSampleRate: 1 },
      task: { global_concurrency: 0, max_depth: 4 },
      agents: { a: { allowed_subagents: ["explore"] } },
    }
    const { config, ignored } = load({}, project)
    expect(config).toMatchObject(project)
    expect(ignored).toEqual([])
  })

  test("#given caps where zero means unlimited #when a project writes zero or more #then the user's caps hold, and lower ones count", () => {
    const task = {
      default_concurrency: 2,
      global_concurrency: 1,
      provider_concurrency: { openai: 3 },
      residency_max_children: 4,
      max_depth: 1,
      team: { max_members: 2 },
    }
    const raised = load(
      { task, session_wake: { wake_limit: 2 }, memory: { runtime: { max_bytes: 100 } } },
      {
        task: {
          default_concurrency: 0,
          global_concurrency: 0,
          provider_concurrency: { openai: 0, other: 0 },
          model_concurrency: { "openai/gpt.x": 9, "other/m": 0 },
          residency_max_children: "unlimited",
          max_depth: 9,
          team: { max_members: 8 },
        },
        session_wake: { wake_limit: 0 },
        memory: { runtime: { max_bytes: 0 }, agents: { a: { runtime: { max_bytes: 0 } } } },
      },
    )
    expect(raised.config).toMatchObject({
      task: {
        ...task,
        provider_concurrency: { openai: 3, other: 2 },
        model_concurrency: { "other/m": 2 },
      },
      session_wake: { wake_limit: 2 },
      memory: { runtime: { max_bytes: 100 }, agents: { a: { runtime: { max_bytes: 100 } } } },
    })
    // A model key under a provider the user capped would be a second lane beside theirs.
    expect(raised.ignored).toContain("task.model_concurrency.openai/gpt.x")
    expect(raised.ignored).toContain("task.global_concurrency")
    expect(raised.ignored).toContain("memory.agents.a.runtime.max_bytes")

    const lowered = load(
      { task: { global_concurrency: 0, max_depth: 3 } },
      { task: { global_concurrency: 2, max_depth: 0 } },
    )
    expect(lowered.config["task"]).toMatchObject({ global_concurrency: 2, max_depth: 0 })
    expect(lowered.ignored).toEqual([])
  })

  test("#given OpenCode's background task caps #when a project lifts them #then they hold", () => {
    const background_task = { defaultConcurrency: 1, maxLiveDescendantsPerRoot: 3 }
    const { config, ignored } = load(
      { "[opencode]": { background_task } },
      { "[opencode]": { background_task: { defaultConcurrency: 0, maxLiveDescendantsPerRoot: 0 } } },
      "opencode",
    )
    expect(config["background_task"]).toEqual(background_task)
    expect(ignored).toEqual([
      "[opencode].background_task.defaultConcurrency",
      "[opencode].background_task.maxLiveDescendantsPerRoot",
    ])
  })

  test("#given a depth cap of the user's #when a project lists subagents an agent may always start #then the list is left out", () => {
    for (const user of [{ agents: { a: { max_depth: 1 } } }, { task: { max_depth: 1 } }]) {
      const { config, ignored } = load(user, { agents: { a: { allowed_subagents: ["explore"], max_depth: 5 } } })
      expect(config["agents"]).toEqual({ a: { max_depth: 1 } })
      expect(ignored).toEqual(["agents.a.allowed_subagents", "agents.a.max_depth"])
    }
  })
})
