import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { createIsolationRuntime, type IsolationRuntime } from "../isolation"
import { cleanupIsolationProjects, tempGitRepo } from "../manager/__fixtures__/isolation-fakes"
import type { TaskRecordStore } from "../store"
import { cleanupProjects, FakeRegistry, seedRecord, settings, tempStore } from "./__fixtures__/lifecycle-fakes"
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

function lifecycle(store: TaskRecordStore, isolation: IsolationRuntime, hostPid: number, alive: readonly number[]) {
  return createTaskLifecycle({
    hostEndpoint: NO_HOST_ENDPOINT,
    store,
    registry: new FakeRegistry(),
    config: settings(),
    hostPid,
    signaller: { isAlive: (pid) => alive.includes(pid), signal: () => {} },
    isolation,
    isolationProbe: { pidAlive: () => "dead", hostSessionAlive: async () => "dead" },
  })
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
      const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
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
      const first = lifecycle(store, isolation, 1001, [1001, 2002]).reconcileOnSessionStart("s1")
      await started.promise

      // when
      await lifecycle(store, isolation, secondHostPid, [1001, 2002]).reconcileOnSessionStart("s2")
      gate.resolve()
      await first

      // then
      expect(captures).toBe(1)
      expect(store.load(TASK_ID)?.isolation?.merge_result?.kind).toBe("retained")
      expect(store.load(TASK_ID)?.host_pid).toBeUndefined()
      expect(store.load(TASK_ID)?.residency_claim).toBeUndefined()
    })
  }
})
