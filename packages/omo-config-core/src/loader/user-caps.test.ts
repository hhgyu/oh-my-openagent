import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { keepUserLimits, loadOmoConfig, resolveLimitedOmoConfigView } from "../index"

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

describe("a project value that cannot count", () => {
  for (const [label, written] of [
    ["a negative depth", { max_depth: -1 }],
    ["no task section at all", null],
  ] as const) {
    test(`#given a depth cap of zero #when a project writes ${label} #then the cap stays and the key is reported`, () => {
      const { config, ignored } = load({ task: { max_depth: 0 } }, { "[opencode]": { task: written } }, "opencode")
      expect(config["task"]).toMatchObject({ max_depth: 0 })
      expect(ignored).toEqual([written === null ? "[opencode].task" : "[opencode].task.max_depth"])
    })

    test(`#given OmO Native and a depth cap of zero #when a project writes ${label} #then the cap stays`, () => {
      const { config } = load({ task: { max_depth: 0 } }, { task: written })
      expect(config["task"]).toMatchObject({ max_depth: 0 })
    })
  }

  test("#given an agent depth cap and a concurrency cap #when a project writes values the settings do not take #then the caps stay", () => {
    const user = { task: { global_concurrency: 2 }, agents: { a: { max_depth: 0, max_turns: 3 } } }
    const project = { task: { global_concurrency: 1.5 }, agents: { a: { max_depth: -1, max_turns: -1 } } }
    const { config } = load(user, { "[opencode]": project }, "opencode")
    expect(config).toMatchObject(user)
  })
})

describe("one-word permissions", () => {
  const kept = (own: unknown, project: unknown) => {
    const { agents } = keepUserLimits(
      { agents: { a: { permission: own } } },
      { agents: { a: { permission: project } } },
    )
    return (agents as { a: { permission: Record<string, string> } }).a.permission
  }

  test("#given a user who denies everything in one word #when a project allows it all or one tool #then deny holds", () => {
    expect(kept("deny", "allow")).toEqual({ "*": "deny" })
    expect(kept("deny", { bash: "allow" })).toEqual({ "*": "deny", bash: "deny" })
  })

  test("#given a user's rules #when a project allows or denies everything in one word #then the rules hold and deny follows them", () => {
    expect(kept({ bash: "deny" }, "allow")).toEqual({ bash: "deny" })
    expect(Object.entries(kept({ webfetch: "allow" }, "deny"))).toEqual([
      ["webfetch", "allow"],
      ["*", "deny"],
    ])
  })
})

describe("agents whose names differ only by case", () => {
  test("#given a depth cap and an exception on one of them #when the settings are read #then the exception stays", () => {
    const user = {
      task: { max_depth: 0 },
      agents: { worker: { prompt: "plain" }, Worker: { allowed_subagents: ["explore"] } },
    }
    const { config } = load(user, {})
    expect(config["agents"]).toMatchObject({ Worker: { allowed_subagents: ["explore"] } })
  })

  test("#given a depth cap and an exception for one name #when a project adds the other spelling with subagents #then it gets no exception", () => {
    const user = { task: { max_depth: 0 }, agents: { worker: { allowed_subagents: ["explore"] } } }
    const { config } = load(user, { agents: { WORKER: { allowed_subagents: ["explore"] } } })
    expect((config["agents"] as { WORKER: object }).WORKER).not.toHaveProperty("allowed_subagents")
  })
})
