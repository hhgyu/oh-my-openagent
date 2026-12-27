import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { createIsolationRuntime, type IsolationRuntime } from "../isolation"
import { cleanupIsolationProjects, tempGitRepo } from "../manager/__fixtures__/isolation-fakes"
import type { TaskRecordStore } from "../store"
import { cleanupProjects, FakeRegistry, seedRecord, settings, tempStore } from "./__fixtures__/lifecycle-fakes"
import { resolveContext } from "./context"
import { createTaskLifecycle } from "./create"
import { NO_HOST_ENDPOINT } from "./host-session"

const TASK_ID = "st_50000001"

afterEach(async () => {
  await cleanupIsolationProjects()
  cleanupProjects()
})

async function seedCrashedRun(fixture: ReturnType<typeof tempGitRepo>, store: TaskRecordStore, hostPid?: number) {
  const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
  const baseline = await runtime.captureBaseline(fixture.repoRoot)
  const handle = await runtime.ensure({
    repoRoot: fixture.repoRoot,
    id: TASK_ID,
    preferred: "auto",
    owner: { host: { pid: 9999 } },
  })
  writeFileSync(join(handle.mergedDir, "only-copy.txt"), "work\n")
  const baselineDir = join(store.stateDir, "isolation", TASK_ID)
  mkdirSync(baselineDir, { recursive: true })
  writeFileSync(join(baselineDir, "baseline.json"), JSON.stringify(baseline))
  const seeded = seedRecord(store, { task_id: TASK_ID, status: "lost", residency_state: "persisted_only" })
  store.replace({
    ...seeded,
    ...(hostPid === undefined ? {} : { host_pid: hostPid }),
    isolation: {
      backend: handle.backend,
      merged_dir: handle.mergedDir,
      base_dir: handle.baseDir,
      mode: "patch",
      apply: true,
    },
  })
}

function dependencies(store: TaskRecordStore, isolation: IsolationRuntime, hostPid: number, alive: readonly number[]) {
  return {
    hostEndpoint: NO_HOST_ENDPOINT,
    store,
    registry: new FakeRegistry(),
    config: settings(),
    hostPid,
    signaller: { isAlive: (pid: number) => alive.includes(pid), signal: () => {} },
    isolation,
    isolationProbe: { pidAlive: () => "dead" as const, hostSessionAlive: async () => "dead" as const },
  }
}

function lifecycle(store: TaskRecordStore, isolation: IsolationRuntime, hostPid: number, alive: readonly number[]) {
  return createTaskLifecycle(dependencies(store, isolation, hostPid, alive))
}

/** Holds the first capture open until `release` is called, and counts every capture. */
function holdFirstCapture(runtime: IsolationRuntime) {
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let captures = 0
  const isolation: IsolationRuntime = {
    ...runtime,
    captureDelta: async (...args) => {
      captures += 1
      if (captures === 1) {
        started.resolve()
        await gate.promise
      }
      return runtime.captureDelta(...args)
    },
  }
  return { isolation, started: started.promise, release: () => gate.resolve(), captures: () => captures }
}

describe("one capture for one crashed run", () => {
  for (const [name, secondHostPid] of [
    ["another process", 2002],
    ["the same process", 1001],
  ] as const) {
    test(`#given a capture in progress #when a session of ${name} starts #then it does not capture again`, async () => {
      // given
      const fixture = tempGitRepo()
      const store = tempStore()
      await seedCrashedRun(fixture, store)
      const held = holdFirstCapture(createIsolationRuntime({ homeDir: fixture.homeDir }))
      const first = lifecycle(store, held.isolation, 1001, [1001, 2002]).reconcileOnSessionStart("s1")
      await held.started

      // when
      await lifecycle(store, held.isolation, secondHostPid, [1001, 2002]).reconcileOnSessionStart("s2")
      held.release()
      await first

      // then
      expect(held.captures()).toBe(1)
      expect(store.load(TASK_ID)?.isolation?.merge_result?.kind).toBe("retained")
      expect(store.load(TASK_ID)?.host_pid).toBeUndefined()
      expect(store.load(TASK_ID)?.residency_claim).toBeUndefined()
    })
  }

  test("#given a capture in progress #when another worker of the same process looks #then it does not capture again", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    await seedCrashedRun(fixture, store)
    const held = holdFirstCapture(createIsolationRuntime({ homeDir: fixture.homeDir }))
    // A query string gives a second instance of the module, as another worker's heap would have.
    const specifier = "./reclaim-isolations?another-worker"
    const otherWorker: typeof import("./reclaim-isolations") = await import(specifier)
    const first = lifecycle(store, held.isolation, 1001, [1001]).reconcileOnSessionStart("s1")
    await held.started

    // when
    await otherWorker.reclaimIsolations(resolveContext(dependencies(store, held.isolation, 1001, [1001])))
    held.release()
    await first

    // then
    expect(held.captures()).toBe(1)
    expect(store.load(TASK_ID)?.residency_claim).toBeUndefined()
  })
})
