import { afterEach, expect, test } from "bun:test"
import { readFileSync, readdirSync, renameSync } from "node:fs"
import { join } from "node:path"

import { configureSharedSubunitLogger } from "@oh-my-opencode/utils"

import { createTaskRecordStore } from "../store"
import { taskEventLogPath } from "../store/event-log"
import { RecordDiagnostic } from "../store/record-error"
import type { TaskRecordStore } from "../store"
import { runTaskOutput } from "../tools/output/output"
import { baseSpec, cleanupProjects, FakeRunner, makeManager, settings, tempProject } from "./__fixtures__/manager-fakes"

afterEach(cleanupProjects)
afterEach(() => configureSharedSubunitLogger(undefined))

test.each(["cancel", "transfer"])(
  "#given a %s during preparation #when the draft is published #then the newer state wins",
  async (change) => {
    const inner = createTaskRecordStore({ project_dir: tempProject() })
    const { manager, inProcess } = makeManager({
      store: {
        ...inner,
        replace(record) {
          if (change === "cancel")
            inner.transition(record.task_id, { type: "cancel", timestamp: new Date().toISOString() })
          else inner.mutate(record.task_id, (fresh) => ({ ...fresh, residency_claim: "successor" }))
          inner.replace(record)
        },
      },
    })
    const result = await manager.start(baseSpec())
    expect(inProcess.startedSpecs).toHaveLength(0)
    if (result.kind !== "start_failed") throw new Error("expected obsolete launch")
    expect(result.error_message).toBe(
      change === "cancel" ? "task was cancelled before launch" : "task ownership changed before launch",
    )
    expect(inner.load(result.task_id)).toMatchObject(
      change === "cancel" ? { status: "cancelled" } : { status: "pending", residency_claim: "successor" },
    )
  },
)

test.each(["launch", "refusal", "fail"])(
  "#given a successor claim #when an obsolete %s transition runs #then the successor is untouched",
  async (stage) => {
    const inner = createTaskRecordStore({ project_dir: tempProject() })
    const { manager, inProcess } = makeManager({
      store: {
        ...inner,
        replace(record) {
          if (stage !== "launch") throw new Error("preparation failed")
          inner.replace(record)
        },
        transition(id, event) {
          if (event.type === (stage === "fail" ? "fail" : "start"))
            inner.mutate(id, (fresh) => ({ ...fresh, residency_claim: "successor" }))
          return inner.transition(id, event)
        },
      },
    })
    const result = await manager.start(baseSpec())
    expect(inProcess.startedSpecs).toHaveLength(0)
    expect(result.kind).toBe("start_failed")
    if (result.kind !== "start_failed") throw new Error("expected refusal")
    expect(result.error_message).toBe("task ownership changed before launch")
    expect(inner.load(result.task_id)).toMatchObject({
      residency_claim: "successor",
      status: stage === "fail" ? "running" : "pending",
    })
  },
)

test("#given removal during preparation #when failure cannot be saved #then registered waits reject", async () => {
  const inner = createTaskRecordStore({ project_dir: tempProject() })
  let waiting: Promise<unknown> | undefined
  const { manager } = makeManager({
    store: {
      ...inner,
      replace(record) {
        waiting = manager
          .waitFor(record.task_id, { signal: AbortSignal.timeout(2000) })
          .catch((error: unknown) => error)
        inner.remove(record.task_id)
        throw new Error("removed during preparation")
      },
    },
  })
  expect((await manager.start(baseSpec())).kind).toBe("start_failed")
  expect(await waiting).toMatchObject({ code: "child_observation_uncertain" })
})

test("#given unavailable diagnostics #when a start fails #then the durable failure still reaches the caller", async () => {
  const inner = createTaskRecordStore({ project_dir: tempProject() })
  const { manager } = makeManager({
    store: {
      ...inner,
      transition() {
        throw new Error("start unavailable opaque-secret")
      },
      appendEvent() {
        throw new Error("audit unavailable")
      },
    },
  })
  configureSharedSubunitLogger((message) => {
    if (message.includes("spawn")) throw new Error("logger unavailable")
  })
  const result = await manager.start(baseSpec())
  if (result.kind !== "start_failed") throw new Error("expected refusal")
  expect(result.error_message).toBe("unexpected spawn failure: Error")
  expect(inner.load(result.task_id)).toMatchObject({ status: "error", error_message: result.error_message })
})

test.each(["bookkeeping", "start"] as const)(
  "#given a permanently held %s record rename #when spawning #then failure is terminal and capacity is reusable",
  async (stage) => {
    // given
    const project = tempProject()
    let attempts = 0
    let blocked = true
    let elapsed = 0
    const runner = new FakeRunner()
    const logs: string[] = []
    configureSharedSubunitLogger((message, data) => logs.push(`${message} ${JSON.stringify(data)}`))
    const durableStore = createTaskRecordStore(
      { project_dir: project },
      {
        platform: "win32",
        rename: (from, to) => {
          attempts += 1
          if (blocked && String(to).endsWith(".json") && (stage === "bookkeeping" || attempts > 1)) {
            throw Object.assign(new Error("EPERM: rename '/Users/private-owner/state/held.json'"), {
              code: "EPERM",
              errno: -4048,
              path: "/Users/private-owner/state/held.json",
            })
          }
          renameSync(from, to)
        },
        sleep: (ms) => {
          elapsed += ms
        },
      },
    )
    const store = {
      ...durableStore,
      remove: () => {
        throw Object.assign(new Error("held target cannot be deleted"), { code: "EPERM" })
      },
    }
    const { manager } = makeManager({
      project,
      store,
      inProcess: runner,
      config: settings({ default_concurrency: 1, max_depth: 1 }),
    })

    // when
    const failed = await manager.start(baseSpec({ name: "held-record", run_in_background: true }))

    // then
    expect(failed.kind).toBe("start_failed")
    if (failed.kind !== "start_failed") throw new Error("expected typed start_failed")
    expect(failed.error_message).not.toBe("")
    expect(store.load(failed.task_id)?.status).toBe("error")
    expect(store.load(failed.task_id)?.residency_state).toBe("disposed")
    const output = await runTaskOutput({ manager, stateDir: store.stateDir }, { task_id: failed.task_id }, "parent-1")
    const rendered = JSON.stringify(output)
    expect(rendered).toContain("EPERM")
    expect(rendered).toContain("-4048")
    expect(rendered).toContain("held.json")
    expect(rendered).not.toContain("/Users/private-owner")
    const failures = logs.filter((line) => line.includes("spawn") && line.includes("EPERM"))
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain("-4048")
    expect(failures[0]).toContain("held.json")
    expect(failures[0]).not.toContain("/Users/private-owner")
    expect(
      createTaskRecordStore({ project_dir: project })
        .list()
        .records.every((record) => record.status !== "pending"),
    ).toBe(true)
    expect(runner.handles.size).toBe(0)
    expect(manager.residentTaskIds()).toEqual([])
    expect(elapsed).toBeGreaterThanOrEqual(1_000)
    expect(readdirSync(join(store.stateDir, "tasks")).filter((file) => file.endsWith(".tmp"))).toEqual([])
    blocked = false
    const next = await manager.start(baseSpec({ name: "held-record" }))
    expect(next.kind).toBe("started")
    if (next.kind !== "started") throw new Error("expected reusable capacity")
    expect(next.name).toBe("held-record")
    runner.handles.get(next.task_id)?.settle({ status: "completed", finalResponse: "done" })
    await manager.waitFor(next.task_id)
  },
)

test.each(["launch", "refusal"] as const)(
  "#given an unexpected %s transition invariant #when spawning #then task_output and one log preserve its distinct cause",
  async (stage) => {
    // given
    const inner = createTaskRecordStore({ project_dir: tempProject() })
    const logs: string[] = []
    configureSharedSubunitLogger((message, data) => logs.push(`${message} ${JSON.stringify(data)}`))
    let claimedId = ""
    const store: TaskRecordStore = {
      ...inner,
      save(record) {
        claimedId = record.task_id
        inner.save(record)
      },
      replace(record) {
        if (stage === "refusal") throw new RecordDiagnostic("initial persistence fault token=private-fixture")
        inner.replace(record)
      },
      transition(taskId, transition) {
        if (stage === "launch") throw new RecordDiagnostic("spawn bookkeeping failure transitions were not applied")
        return { ...inner.transition(taskId, transition), applied: false }
      },
    }
    const { manager, inProcess } = makeManager({ store })
    // when
    const result = await manager.start(baseSpec({ name: "invariant" }))
    // then
    const output = await runTaskOutput({ manager, stateDir: store.stateDir }, { task_id: claimedId }, "parent-1")
    expect(JSON.stringify(output)).toContain("transitions were not applied")
    expect(JSON.stringify(output)).toContain("unexpected")
    expect(inProcess.startedSpecs).toEqual([])
    const failures = logs.filter((line) => line.includes("transitions were not applied"))
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain("unexpected")
    if (stage === "refusal") {
      if (result.kind !== "start_failed") throw new Error("expected a refused start")
      expect(result.error_message).toContain("initial persistence fault")
      expect(result.error_message).toContain("transitions were not applied")
      expect(inner.load(claimedId)?.error_message).toBe(result.error_message)
      expect(JSON.stringify([result, output, logs])).not.toContain("private-fixture")
    }
  },
)

test("#given a newer live child #when an old launch failure is fenced out #then its name remains reserved", async () => {
  // given
  const inner = createTaskRecordStore({ project_dir: tempProject() })
  let intercept = true
  const store: TaskRecordStore = {
    ...inner,
    transition(taskId, transition) {
      if (intercept && transition.type === "start") {
        intercept = false
        inner.mutate(taskId, (record) => ({ ...record, status: "running", child_session_id: "newer-child" }))
        throw Object.assign(new Error("obsolete write failed"), { code: "EPERM" })
      }
      return inner.transition(taskId, transition)
    },
  }
  const { manager } = makeManager({ store })
  // when
  const obsolete = await manager.start(baseSpec({ name: "live" }))
  const next = await manager.start(baseSpec({ name: "live" }))
  // then
  expect(obsolete.kind).toBe("start_failed")
  if (obsolete.kind !== "start_failed") throw new Error("expected obsolete failure")
  expect(store.load(obsolete.task_id)?.status).toBe("running")
  expect(next.kind).toBe("started")
  if (next.kind !== "started") throw new Error("expected next task")
  expect(next.name).toBe("live-2")
})

test("#given a queued task #when both start and failure persistence are locked #then waits reject without claiming a terminal state", async () => {
  const inner = createTaskRecordStore({ project_dir: tempProject() })
  let blocked: string | undefined
  const runner = new FakeRunner()
  const { manager } = makeManager({
    config: settings({ default_concurrency: 1, max_depth: 1 }),
    inProcess: runner,
    store: {
      ...inner,
      transition(id, event) {
        if (id === blocked && event.type === "start") throw new Error("start lock unavailable")
        return inner.transition(id, event)
      },
      markSpawnFailed(record, message) {
        if (record.task_id === blocked) throw new Error("failure lock unavailable")
        return inner.markSpawnFailed(record, message)
      },
    },
  })
  const active = await manager.start(baseSpec())
  const queued = await manager.start(baseSpec({ run_in_background: true }))
  if (active.kind !== "started" || queued.kind !== "started") throw new Error("expected two admissions")
  expect(queued.status).toBe("pending")
  blocked = queued.task_id
  const signal = AbortSignal.timeout(2000)
  const waiting = manager.waitFor(blocked, { signal })
  runner.handles.get(active.task_id)?.settle({ status: "completed", finalResponse: "done" })
  await expect(waiting).rejects.toMatchObject({ code: "child_observation_uncertain" })
  await expect(manager.waitFor(blocked, { signal })).rejects.toMatchObject({ code: "child_observation_uncertain" })
  expect(inner.load(blocked)?.status).toBe("pending")
  expect(runner.handles.has(blocked)).toBe(false)
})

test("#given a queued child with a permanent start-write refusal #when capacity frees #then its existing waiter receives terminal failure", async () => {
  // given
  const project = tempProject()
  let blockedId: string | undefined
  const store = createTaskRecordStore(
    { project_dir: project },
    {
      platform: "win32",
      rename: (from, to) => {
        if (blockedId !== undefined && String(to).endsWith(`${blockedId}.json`)) {
          throw Object.assign(new Error("synthetic held queued record"), { code: "EPERM" })
        }
        renameSync(from, to)
      },
      sleep: () => {},
    },
  )
  const runner = new FakeRunner()
  const { manager } = makeManager({
    project,
    store,
    inProcess: runner,
    config: settings({ default_concurrency: 1, max_depth: 1 }),
  })
  const active = await manager.start(baseSpec())
  const queued = await manager.start(baseSpec({ run_in_background: true }))
  if (active.kind !== "started" || queued.kind !== "started") throw new Error("expected admitted and queued tasks")
  expect(queued.status).toBe("pending")
  expect((await manager.sendToTask({ idOrName: queued.task_id, message: "queued instruction" })).kind).toBe("queued")
  blockedId = queued.task_id
  const controller = new AbortController()
  const waiting = manager.waitFor(queued.task_id, { signal: controller.signal })
  const watchdog = setTimeout(() => controller.abort(new Error("queued start failure did not settle")), 2_000)
  try {
    // when
    runner.handles.get(active.task_id)?.settle({ status: "completed", finalResponse: "done" })
    const result = await waiting
    // then
    expect(result.status).toBe("error")
    expect(result.error_message).not.toBe("")
    expect(store.load(queued.task_id)?.status).toBe("error")
    expect(store.load(queued.task_id)?.pending_steering ?? []).toHaveLength(0)
    const audit = readFileSync(taskEventLogPath(store.stateDir, queued.task_id), "utf8")
    expect(audit.match(/"type":"task_start_failed"/g)).toHaveLength(1)
    expect(runner.handles.has(queued.task_id)).toBe(false)
    // Retaining the terminal record preserves its background origin, not a live registration.
    expect(manager.wasBackground(queued.task_id)).toBe(true)
    expect(manager.get(queued.task_id)?.residency_state).toBe("disposed")
    expect(manager.residentTaskIds()).not.toContain(queued.task_id)
    expect(readdirSync(join(store.stateDir, "tasks")).filter((file) => file.endsWith(".tmp"))).toEqual([])
  } finally {
    clearTimeout(watchdog)
  }
})
