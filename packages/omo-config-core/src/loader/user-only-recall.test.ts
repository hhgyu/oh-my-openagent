import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { loadOmoConfig } from "../index"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function load(user: object, project: object, harness: "senpi" | "opencode" = "senpi") {
  const root = mkdtempSync(join(tmpdir(), "omo-user-only-recall-"))
  roots.push(root)
  const homeDir = join(root, "home")
  const cwd = join(homeDir, "work", "project")
  mkdirSync(join(homeDir, ".omo"), { recursive: true })
  mkdirSync(join(cwd, ".omo"), { recursive: true })
  writeFileSync(join(homeDir, ".omo", "omo.jsonc"), JSON.stringify(user))
  writeFileSync(join(cwd, ".omo", "omo.jsonc"), JSON.stringify(project))
  return loadOmoConfig({ cwd, env: { HOME: homeDir }, platform: "linux", harness, profile: "work" })
}

const on = { memory: { recall: { session_model_fallback: true } } }
const off = { memory: { recall: { session_model_fallback: false } } }

describe("memory.recall.session_model_fallback comes from the user's files only", () => {
  test.each([
    ["the shared base", on],
    ["a harness block", { "[senpi]": on }],
    ["a profile", { profiles: { work: on } }],
    ["a profile's harness block", { profiles: { work: { "[senpi]": on } } }],
  ])(
    "#given a project turning it on in %s #when the user said off #then it stays off and the project is told",
    (_where, project) => {
      const { config, diagnostics } = load(off, project)

      expect(config.memory?.recall?.session_model_fallback).toBe(false)
      const refused = diagnostics.filter((diagnostic) => diagnostic.kind === "invalid-value")
      expect(refused.flatMap((diagnostic) => diagnostic.issuePaths ?? [])).toEqual([
        expect.stringMatching(/memory\.recall\.session_model_fallback$/),
      ])
    },
  )

  test("#given a project agent override turning it on #when the user's agent override said off #then the user's stands", () => {
    const agent = (value: boolean) => ({
      memory: { agents: { research: { recall: { session_model_fallback: value } } } },
    })

    const { config } = load(agent(false), agent(true))

    expect(config.memory?.agents?.["research"]?.recall?.session_model_fallback).toBe(false)
  })

  test("#given the user turned it on #when a project says off #then the user's value stands and the project's other keys apply", () => {
    const { config } = load(on, { memory: { recall: { session_model_fallback: false, max_items: 2 } } })

    expect(config.memory?.recall).toMatchObject({ session_model_fallback: true, max_items: 2 })
  })

  // `[opencode]` is freeform, so a project can replace any object there with `null`.
  test.each([
    ["the agent's recall", { "[opencode]": { memory: { agents: { research: { recall: null } } } } }],
    ["the agent", { "[opencode]": { memory: { agents: { research: null } } } }],
    ["every agent", { "[opencode]": { memory: { agents: null } } }],
    ["the memory block", { "[opencode]": { memory: null } }],
    ["the memory block from a profile", { profiles: { work: { "[opencode]": { memory: null } } } }],
  ])(
    "#given a project's [opencode] block erasing %s #when the user opted one agent out #then both choices stand",
    (_what, project) => {
      const user = {
        memory: {
          recall: { session_model_fallback: true },
          agents: { research: { recall: { session_model_fallback: false } } },
        },
      }

      const { config } = load(user, project, "opencode")

      expect(config.memory?.agents?.["research"]?.recall?.session_model_fallback).toBe(false)
      expect(config.memory?.recall?.session_model_fallback).toBe(true)
    },
  )

  test("#given a project turning it on for an agent the user never named #when loaded #then that agent has no choice of its own", () => {
    const { config } = load(
      off,
      {
        "[opencode]": { memory: { agents: { research: { recall: { session_model_fallback: true, max_items: 2 } } } } },
      },
      "opencode",
    )

    expect(config.memory?.agents?.["research"]?.recall).toEqual({ max_items: 2 })
  })
})
