import { afterEach, describe, expect, test } from "bun:test"

import { ParentRetiredError } from "../runners/parent-link"
import { RpcProcessRunner } from "../runners/rpc-process"
import type { TaskRecordStore } from "../store"
import { createRpcManagedRunner } from "./runner"
import type { ManagedRunner } from "./types"
import { cleanupProjects, launchSettled, makeManager, settings } from "./__fixtures__/manager-fakes"

afterEach(() => cleanupProjects())

// The parent's approval source once its session has shut down, under the real process runner.
function quitParentRunner(spawned: string[]) {
  return new RpcProcessRunner({
    modelAdmission: async () => {},
    parentPermission: {
      current: () => {
        throw new ParentRetiredError()
      },
      onChange: () => () => {},
    },
    buildSpawn: (spec) => ({ command: process.execPath, args: [], cwd: spec.cwd, env: process.env }),
    spawnChild: () => {
      spawned.push("child")
      throw new Error("no child may start under a retired parent")
    },
  })
}

const START = {
  prompt: "work",
  parent_session_id: "parent-1",
  depth: 1,
  execution_mode: "process",
  category: "quick",
} as const

describe("TaskManager launch under a parent that shut down", () => {
  test("#given a first launch still opening #when the parent has quit #then the task is parked for the next session", async () => {
    // given
    const spawned: string[] = []
    const { manager, store } = makeManager({ process: createRpcManagedRunner(quitParentRunner(spawned)) })

    // when
    const result = await manager.start(START)
    if (result.kind === "started") await launchSettled(manager, result.task_id)

    // then
    const record = store.list().records[0]
    expect(spawned).toEqual([])
    expect(record?.status).toBe("running")
    expect(record?.residency_state).toBe("persisted_only")
    expect(record?.host_pid).toBeUndefined()
    expect(record?.started_at).toBeUndefined()
    expect(record?.error_message).toBeUndefined()
  })

  test("#given a newer launch took the task #when the older launch learns the parent has quit #then the newer run keeps its claim", async () => {
    // given
    const taken: { store?: TaskRecordStore } = {}
    const superseded: ManagedRunner = {
      start: (spec) => {
        taken.store?.mutate(spec.taskId, (fresh) => ({ ...fresh, residency_claim: "newer-launch" }))
        return Promise.reject(new ParentRetiredError())
      },
    }
    const { manager, store } = makeManager({ process: superseded })
    taken.store = store

    // when
    const result = await manager.start(START)
    if (result.kind === "started") await launchSettled(manager, result.task_id)

    // then
    const record = store.list().records[0]
    expect(record?.residency_claim).toBe("newer-launch")
    expect(record?.host_pid).toBeDefined()
    expect(record?.residency_state).not.toBe("persisted_only")
  })

  test("#given automatic revival is off #when the parent quits under a first launch #then the task reports the shutdown", async () => {
    // given
    const spawned: string[] = []
    const { manager, store } = makeManager({
      process: createRpcManagedRunner(quitParentRunner(spawned)),
      config: settings({ default_concurrency: 5, max_depth: 1, resume_children: false }),
    })

    // when
    const result = await manager.start(START)
    if (result.kind === "started") await launchSettled(manager, result.task_id)

    // then
    const record = store.list().records[0]
    expect(spawned).toEqual([])
    expect(record?.status).toBe("error")
    expect(record?.error_message).toBe("The parent session shut down before the child started.")
  })
})
