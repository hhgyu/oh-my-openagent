import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ManagedChildHandle, ManagedRunner, ManagedStartSpec, RunnerOutcome } from "@oh-my-opencode/senpi-task"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import type { RunnerBuildContext, TaskRunnerFactories } from "./engine"
import { createTaskComponent } from "./index"

// What the task component hands its engine, read where a child is launched (omo#10378): the allow-list each launch reads.

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function project(config: unknown): string {
  const cwd = mkdtempSync(join(tmpdir(), "omo-senpi-task-wiring-"))
  roots.push(cwd)
  mkdirSync(join(cwd, ".omo"), { recursive: true })
  writeFileSync(join(cwd, ".omo", "omo.json"), `${JSON.stringify(config)}\n`)
  return cwd
}

function capturing(): { factories: TaskRunnerFactories; contexts: RunnerBuildContext[]; specs: ManagedStartSpec[] } {
  const contexts: RunnerBuildContext[] = []
  const specs: ManagedStartSpec[] = []
  const runner = (context: RunnerBuildContext): ManagedRunner => {
    contexts.push(context)
    return {
      start: (spec) => {
        specs.push(spec)
        const handle: ManagedChildHandle = {
          task_id: spec.taskId,
          sessionId: undefined,
          pid: undefined,
          steer: () => Promise.resolve(),
          followUp: () => Promise.resolve(),
          abort: () => Promise.resolve(),
          subscribe: () => () => {},
          waitForOutcome: () => new Promise<RunnerOutcome>(() => {}),
          lastAssistantText: () => undefined,
          dispose: () => Promise.resolve(),
        }
        return Promise.resolve(handle)
      },
    }
  }
  return { factories: { inProcess: runner, process: runner }, contexts, specs }
}

function ctxFor(pi: FakeExtensionAPI): ComponentContext {
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
  return { logger, config: { getFlag: (name) => pi.getFlag(name) }, getCapturedTools: () => [] }
}

async function registered(cwd: string) {
  const pi = new FakeExtensionAPI()
  const capture = capturing()
  await createTaskComponent({
    resolveCwd: () => cwd,
    loadJobWidgetHost: async () => ({}),
    runnerFactories: capture.factories,
  }).register(pi, ctxFor(pi))
  return { pi, ...capture }
}

describe("the task component's engine wiring", () => {
  test("#given task.allowedProviders narrowed after registration #when a child launch reads the allow-list #then it reads the narrowed list at once", async () => {
    // given
    const cwd = project({ task: { allowedProviders: ["opencodex", "omo-mock"] } })
    const { contexts } = await registered(cwd)
    expect(contexts.length).toBeGreaterThan(0)
    expect(contexts[0]?.allowedProviders?.()).toEqual(["opencodex", "omo-mock"])

    // when - narrowed inside the planner's cache window
    writeFileSync(join(cwd, ".omo", "omo.json"), `${JSON.stringify({ task: { allowedProviders: ["opencodex"] } })}\n`)

    // then
    for (const context of contexts) expect(context.allowedProviders?.()).toEqual(["opencodex"])
  })

  // LEAD read of #16403 (F3): a malformed list saved mid-session is rejected as a reload, but that must never leave the
  // session less restricted than a fresh load of the same file, which allows nothing.
  test.each([
    ["a malformed list over no list", undefined],
    ["a malformed list over a list", ["opencodex"]],
  ] as const)(
    "#given %s #when the next child launch reads the list #then it allows nothing",
    async (_label, before) => {
      // given
      const cwd = project(before === undefined ? {} : { task: { allowedProviders: before } })
      const { contexts } = await registered(cwd)
      expect(contexts[0]?.allowedProviders?.()).toEqual(before)

      // when - saved as a string, not a list
      writeFileSync(join(cwd, ".omo", "omo.json"), `${JSON.stringify({ task: { allowedProviders: "opencodex" } })}\n`)

      // then
      for (const context of contexts) expect(context.allowedProviders?.()).toEqual([])
    },
  )
})
