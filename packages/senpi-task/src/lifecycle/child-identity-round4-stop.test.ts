import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"

import { fakeHandle, FakeRegistry, seedRecord, settings, tempStore } from "./__fixtures__/lifecycle-fakes"
import {
  addArtifact,
  bootField,
  cleanupRound4,
  currentBoot,
  engineFor,
  expired,
  fakeSignaller,
  lifecycleFor,
  pidOf,
  spawnReal,
  startOf,
  stamp,
} from "./__fixtures__/round4-child-fakes"
import { createTaskLifecycle } from "./create"
import { NO_HOST_ENDPOINT } from "./host-session"
import { makeFakeHandle } from "../steering/__fixtures__/steering-fakes"
import { createSteeringEngine } from "../steering/engine"
import { RpcGroupUnconfirmedError } from "../runners/rpc/terminate"
import { runTaskCancel } from "../tools/control/cancel"
import { childStartFields, childState } from "./child-identity"

afterEach(cleanupRound4)

describe("child identity round 4 — old records, unreadable identity and stop outcomes", () => {
  test("(c) a pid-only old record signals nobody, whoever holds that pid now", async () => {
    const store = tempStore()
    const id = "st_14550006"
    const fake = fakeSignaller(700002)
    expired(store, id, 700002)

    const result = await lifecycleFor(store, { signaller: fake.signaller }).cleanupExpiredRecords()

    expect(fake.signals).toEqual([])
    expect(result.deleted).not.toContain(id)
    expect(store.load(id)?.pid).toBe(700002)
  })

  test("(c) native start identity uses this platform branch, with no boot field outside Linux", async () => {
    const child = await spawnReal(process.execPath)
    const pid = pidOf(child)
    const start = startOf(pid)
    const fields = childStartFields(pid)
    if (start === null) throw new Error("missing start identity")
    expect(fields.child_start).toBe(start)
    if (process.platform === "linux") {
      expect(start?.startsWith("linux-proc-start-ticks:")).toBe(true)
      expect(fields.child_boot).toBe(currentBoot())
    } else if (process.platform === "darwin") {
      expect(start?.startsWith("proc-start-epoch:")).toBe(true)
      expect(fields.child_boot).toBeUndefined()
    } else if (process.platform === "win32") {
      expect(start?.startsWith("win32-creation-filetime:")).toBe(true)
      expect(fields.child_boot).toBeUndefined()
    }
  })

  test("(c) an unreadable start at registration is marked, never a pid-only old record", async () => {
    const pid = 2_147_483_646
    const fields = childStartFields(pid)
    expect(fields).toEqual({ pid, child_start: "unreadable" })
    const fake = fakeSignaller(pid)
    expect(childState({ signaller: fake.signaller }, fields)).toBe("unreadable")
    const store = tempStore()
    const id = "st_14550011"
    seedRecord(store, {
      task_id: id,
      status: "running",
      execution_mode: "process",
      pid,
      residency_state: "rpc_detached",
    })
    stamp(store, id, { child_start: "unreadable" })
    const engine = engineFor(store, lifecycleFor(store, { signaller: fake.signaller }))
    const manager = { cancelTask: engine.cancelTask, get: (taskId: string) => store.load(taskId) ?? undefined }
    const result = await runTaskCancel(manager, { task_id: id })

    expect(fake.signals).toEqual([])
    expect(result.details).toMatchObject({ kind: "cancelled", unproved_child: { pid } })
  })

  test("(d) unreadable identity: TTL sends no signal and keeps the record and artifact", async () => {
    const store = tempStore()
    const id = "st_14550007"
    const fake = fakeSignaller(700003)
    const artifact = addArtifact(store, id)
    expired(store, id, 700003)
    stamp(store, id, { child_start: "linux-proc-start-ticks:1", ...bootField() })

    const result = await lifecycleFor(store, { signaller: fake.signaller }).cleanupExpiredRecords()

    expect(fake.signals).toEqual([])
    expect(result.retained).toContain(id)
    expect(store.load(id)).not.toBeNull()
    expect(existsSync(artifact)).toBe(true)
  })

  test("(d) unreadable identity: cancel tells the person once and leaves the record", async () => {
    const store = tempStore()
    const id = "st_14550008"
    const fake = fakeSignaller(700004)
    seedRecord(store, {
      task_id: id,
      status: "running",
      execution_mode: "process",
      pid: 700004,
      residency_state: "rpc_detached",
    })
    stamp(store, id, { child_start: "linux-proc-start-ticks:1", ...bootField() })
    const engine = engineFor(store, lifecycleFor(store, { signaller: fake.signaller }))
    const manager = { cancelTask: engine.cancelTask, get: (taskId: string) => store.load(taskId) ?? undefined }

    const result = await runTaskCancel(manager, { task_id: id })
    const text = result.content[0]?.type === "text" ? result.content[0].text : ""

    expect(fake.signals).toEqual([])
    expect(result.details).toMatchObject({ kind: "cancelled", unproved_child: { pid: 700004 } })
    expect(text.match(/700004/g)).toHaveLength(1)
    expect(store.load(id)?.pid).toBe(700004)
  })

  test("(e) a child ended by SIGTERM is observed ended, never reported left alone", async () => {
    const child = await spawnReal(process.execPath)
    const store = tempStore()
    const id = "st_14550009"
    seedRecord(store, {
      task_id: id,
      status: "running",
      execution_mode: "process",
      pid: child.pid,
      residency_state: "rpc_detached",
    })
    stamp(store, id, { child_start: startOf(pidOf(child)), ...bootField() })
    const fake = fakeSignaller(pidOf(child), (signal) => {
      if (signal === "SIGTERM") fake.setAlive(false)
    })
    const outcome = await engineFor(store, lifecycleFor(store, { signaller: fake.signaller })).cancelTask(id)

    expect(fake.signals).toEqual([child.pid + ":SIGTERM"])
    expect(store.load(id)?.pid).toBeUndefined()
    if (outcome.kind === "cancelled") expect(outcome.unproved_child).toBeUndefined()
  })

  test("(e) a child that survives SIGKILL gets its own words, not the unproved notice", async () => {
    const child = await spawnReal(process.execPath)
    const pid = pidOf(child)
    const store = tempStore()
    const id = "st_14550012"
    seedRecord(store, {
      task_id: id,
      status: "running",
      execution_mode: "process",
      pid,
      residency_state: "rpc_detached",
    })
    stamp(store, id, { child_start: startOf(pid), ...bootField() })
    const fake = fakeSignaller(pid)
    const engine = engineFor(store, lifecycleFor(store, { signaller: fake.signaller, orphanKillDelayMs: 20 }))
    const manager = { cancelTask: engine.cancelTask, get: (taskId: string) => store.load(taskId) ?? undefined }
    const result = await runTaskCancel(manager, { task_id: id })
    const text = result.content[0]?.type === "text" ? result.content[0].text : ""

    expect(fake.signals).toEqual([pid + ":SIGTERM", pid + ":SIGKILL"])
    expect(result.details).toMatchObject({ kind: "cancelled", survived_child: { pid } })
    expect(text).toContain("survived SIGKILL")
    expect(text).not.toContain("could not be proved")
  })

  test("(e) a live child whose group still runs unidentified members is reported, not plainly cancelled", async () => {
    const store = tempStore()
    const id = "st_14550013"
    seedRecord(store, { task_id: id, status: "running", execution_mode: "process", pid: 700013 })
    const registry = new FakeRegistry()
    const handle = {
      ...fakeHandle(id, "rpc", [], { pid: 700013 }),
      terminate: async () => {
        throw new RpcGroupUnconfirmedError(700013)
      },
    }
    registry.add(handle)
    const lifecycle = createTaskLifecycle({ hostEndpoint: NO_HOST_ENDPOINT, store, registry, config: settings() })
    const engine = createSteeringEngine({
      store,
      liveHandle: () => ({ ...makeFakeHandle(id, "rpc").handle, terminate: handle.terminate }),
      reserveForRevive: () => ({ ok: true, commit: () => undefined, release: () => undefined }),
      dequeuePending: () => false,
      destruction: lifecycle,
      runStatsSnapshot: () => undefined,
      now: () => Date.parse("2026-10-29T00:00:00.000Z"),
    })
    const manager = { cancelTask: engine.cancelTask, get: (taskId: string) => store.load(taskId) ?? undefined }

    const result = await runTaskCancel(manager, { task_id: id })

    expect(result.details).toMatchObject({ kind: "cancelled", unconfirmed_group: 700013 })
    // The root has exited: nothing here may call it alive.
    expect(result.details).not.toHaveProperty("survived_child")
  })

  test("(e) a child that outlives SIGTERM is observed gone after SIGKILL before the outcome", async () => {
    const child = await spawnReal(process.execPath)
    const store = tempStore()
    const id = "st_14550010"
    seedRecord(store, {
      task_id: id,
      status: "running",
      execution_mode: "process",
      pid: child.pid,
      residency_state: "rpc_detached",
    })
    stamp(store, id, { child_start: startOf(pidOf(child)), ...bootField() })
    const fake = fakeSignaller(pidOf(child), (signal) => {
      if (signal === "SIGKILL") setTimeout(() => fake.setAlive(false), 5)
    })
    const outcome = await engineFor(
      store,
      lifecycleFor(store, { signaller: fake.signaller, orphanKillDelayMs: 20 }),
    ).cancelTask(id)

    expect(fake.signals).toEqual([child.pid + ":SIGTERM", child.pid + ":SIGKILL"])
    expect(store.load(id)?.pid).toBeUndefined()
    if (outcome.kind === "cancelled") expect(outcome.unproved_child).toBeUndefined()
  })
})
