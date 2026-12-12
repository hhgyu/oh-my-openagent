import { describe, expect, it } from "bun:test"
import { resolveCategory } from "@oh-my-opencode/senpi-task/category-resolver"
import { join, resolve } from "node:path"
import { applyAgents } from "../agents"
import { recordingEditor } from "../agents/test-support"
import { loadRuntimeConfig } from "../config/runtime"
import { loadModelsRoster, modelsRoster } from "./models-roster"

const home = resolve("virtual-models-roster-home")
const cwd = join(home, "project")
const user = join(home, ".omo", "omo.jsonc")
const project = join(cwd, ".omo", "omo.jsonc")

function options(files: Record<string, unknown>) {
  return {
    env: { HOME: home },
    platform: "linux" as const,
    fileSystem: {
      existsSync: (path: string) => Object.hasOwn(files, path),
      readFileSync: (path: string) => JSON.stringify(files[path]),
    },
  }
}

function load(files: Record<string, unknown>) {
  return loadModelsRoster(cwd, options(files))
}

describe("v2 models roster", () => {
  it("#given category model lists with malformed references #when building the roster #then each category row equals what V2 delegation resolves", () => {
    // given
    const snapshot = loadRuntimeConfig({
      ...options({
        [user]: {
          exclude_models: ["mock/excluded"],
          categories: {
            quick: { models: ["provider/", "mock/valid"] },
            "deep-low": { model: "mock/deep-1", fallback_models: ["mock/deep-2"] },
            writing: { models: ["provider/"] },
            artistry: { models: ["mock/art"], disable: true },
            "unspecified-low": { models: ["mock/excluded", "mock/listed"], model: "mock/legacy" },
          },
        },
        [project]: { categories: { "deep-low": { model: "mock/deep-project" } } },
      }),
      cwd,
    })
    const hostCatalog = ["valid", "deep-1", "deep-2", "deep-project", "art", "excluded", "listed", "legacy"].map(
      (id) => ({ provider: "mock", id }),
    )
    const registry = {
      getAvailable: () => hostCatalog,
      find: (provider: string, id: string) =>
        hostCatalog.find((entry) => entry.provider === provider && entry.id === id),
    }

    // when
    const rows = modelsRoster(snapshot)

    // then
    const delegated = Object.keys(snapshot.config.categories ?? {}).flatMap((name) => {
      const resolution = resolveCategory(name, snapshot.config, registry)
      return resolution.kind === "resolved" ? [{ label: resolution.category, model: resolution.spec.model.id }] : []
    })
    expect(rows).toEqual(delegated.sort((left, right) => left.label.localeCompare(right.label)))
    expect(rows).toEqual([
      { label: "deep-low", model: "deep-project" },
      { label: "quick", model: "valid" },
      { label: "unspecified-low", model: "listed" },
    ])
  })

  it("#given custom agents and invalid model refs #when building the roster #then it equals the models V2 registration applies", () => {
    // given
    const snapshot = loadRuntimeConfig({
      ...options({
        [user]: {
          agents: { "custom-model": { model: "mock/valid" }, oracle: { model: "provider/" } },
          "[opencode]": { agents: { explore: { model: "mock/explore#high" }, metis: { model: "no-provider" } } },
        },
      }),
      cwd,
    })
    const { editor, entries } = recordingEditor()
    const warnings: string[] = []

    // when
    applyAgents(editor, snapshot.agents, (message) => warnings.push(message))
    const rows = modelsRoster(snapshot)

    // then
    const applied = [...entries.values()]
      .flatMap((agent) => (agent.model === undefined ? [] : [{ label: agent.id, model: agent.model.id }]))
      .sort((left, right) => left.label.localeCompare(right.label))
    expect(rows).toEqual(applied)
    expect(rows).toEqual([
      { label: "custom-model", model: "valid" },
      { label: "explore", model: "explore" },
    ])
    expect(warnings.some((message) => message.includes("agents.oracle.model"))).toBe(true)
  })
  it("#given unified config #when loading the roster #then it lists the agent and category models V2 applies", () => {
    // given
    const files = {
      [user]: {
        models: { chosen: { model: "mock/chosen-1" } },
        categories: {
          quick: { models: ["mock/quick-1", "mock/quick-2"] },
          "deep-low": { model: "chosen" },
          writing: { model: "mock/writing-1", disable: true },
        },
        "[opencode]": {
          disabled_agents: ["momus"],
          agents: {
            oracle: { model: "chosen" },
            explore: { models: [{ model: "mock/explore-1", reasoning: "low" }], model: "mock/ignored" },
            momus: { model: "mock/momus-1" },
            librarian: { model: "no-provider" },
            metis: { reasoning: "high" },
          },
        },
      },
    }

    // when
    const rows = load(files)

    // then
    expect(rows).toEqual([
      { label: "deep-low", model: "chosen-1" },
      { label: "explore", model: "explore-1" },
      { label: "oracle", model: "chosen-1" },
      { label: "quick", model: "quick-1" },
    ])
  })

  it("#given a project layer #when it overrides a user model #then the roster shows the project model", () => {
    // given
    const files = {
      [user]: { "[opencode]": { agents: { oracle: { model: "mock/user-oracle" } } } },
      [project]: { "[opencode]": { agents: { oracle: { model: "mock/project-oracle" } } } },
    }

    // when
    const rows = load(files)

    // then
    expect(rows).toEqual([{ label: "oracle", model: "project-oracle" }])
  })

  it("#given no model config #when loading the roster #then it is empty", () => {
    // when
    const rows = load({})

    // then
    expect(rows).toEqual([])
  })
})
