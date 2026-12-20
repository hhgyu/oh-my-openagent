import { afterEach, expect, test } from "bun:test"
import { createTaskRecordStore } from "../store"
import type { TaskRecordStore } from "../store"
import { runTaskOutput } from "../tools/output/output"
import {
  baseSpec,
  categoryPlanner,
  cleanupProjects,
  makeHandle,
  settings,
  tempProject,
} from "./__fixtures__/manager-fakes"
import { createTaskManager } from "./manager"

afterEach(cleanupProjects)

const LAST_SEEN_MS = Date.UTC(2026, 11, 20, 12, 0, 0)

async function fixture() {
  const project = tempProject()
  const real = createTaskRecordStore({ project_dir: project })
  const enumerations = { count: 0 }
  const store: TaskRecordStore = {
    ...real,
    list: () => {
      enumerations.count += 1
      return real.list()
    },
  }
  const fake = makeHandle("st_exact")
  const runner = {
    start: async (spec: { taskId: string }) => ({ ...fake.handle, task_id: spec.taskId, lastSeen: () => LAST_SEEN_MS }),
  }
  const manager = createTaskManager({
    store,
    runners: { "in-process": runner, process: runner },
    planner: categoryPlanner(),
    config: settings(),
    cwd: project,
  })
  const started = await manager.start(baseSpec({ run_in_background: true }))
  if (started.kind !== "started") throw new Error("expected a started child")
  return {
    manager,
    store,
    enumerations,
    project,
    taskId: started.task_id,
    dispose: () => manager.forget(started.task_id, { path: "park" }),
  }
}

test("an exact id read in the caller scope loads one row with the live last_seen_at and never enumerates the store", async () => {
  // Given a live child owned by parent-1
  const child = await fixture()
  try {
    child.enumerations.count = 0
    // When the owner asks for that exact id through the scoped query
    const listed = child.manager.list({ scope: "parent-session", session_id: "parent-1", task_id: child.taskId })
    // Then one projected row returns and the store was never listed
    expect(listed.map((entry) => entry.record.task_id)).toEqual([child.taskId])
    expect(listed[0]?.record.last_seen_at).toBe(new Date(LAST_SEEN_MS).toISOString())
    expect(child.enumerations.count).toBe(0)
  } finally {
    child.dispose()
  }
})

test("an exact id owned by another session or missing returns nothing without enumerating", async () => {
  const child = await fixture()
  try {
    child.enumerations.count = 0
    expect(child.manager.list({ scope: "parent-session", session_id: "other", task_id: child.taskId })).toEqual([])
    expect(child.manager.list({ scope: "parent-session", session_id: "parent-1", task_id: "st_missing" })).toEqual([])
    expect(child.enumerations.count).toBe(0)
  } finally {
    child.dispose()
  }
})

test("task_output by exact id reads one record, keeps the live projection, and hides foreign or absent callers", async () => {
  const child = await fixture()
  try {
    child.enumerations.count = 0
    const deps = { manager: child.manager, stateDir: child.store.stateDir }
    const own = await runTaskOutput(deps, { task_id: child.taskId }, "parent-1")
    expect(own.details).toMatchObject({ kind: "status", snapshot: { task_id: child.taskId } })
    expect(child.enumerations.count).toBe(0)

    const foreign = await runTaskOutput(deps, { task_id: child.taskId }, "other")
    expect(foreign.details).toMatchObject({ kind: "not_found" })
    const anonymous = await runTaskOutput(deps, { task_id: child.taskId }, undefined)
    expect(anonymous.details).toMatchObject({ kind: "not_found" })
  } finally {
    child.dispose()
  }
})
