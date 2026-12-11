import { describe, expect, it } from "bun:test"
import { join, resolve } from "node:path"
import { loadModelsRoster } from "./models-roster"

const home = resolve("virtual-models-roster-home")
const cwd = join(home, "project")
const user = join(home, ".omo", "omo.jsonc")
const project = join(cwd, ".omo", "omo.jsonc")

function load(files: Record<string, unknown>) {
  return loadModelsRoster(cwd, {
    env: { HOME: home },
    platform: "linux",
    fileSystem: {
      existsSync: (path: string) => Object.hasOwn(files, path),
      readFileSync: (path: string) => JSON.stringify(files[path]),
    },
  })
}

describe("v2 models roster", () => {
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
