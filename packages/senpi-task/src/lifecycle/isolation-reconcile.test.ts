import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"

import { markIsolationSaved, type OwnerProbe, type OwnerStatus } from "@oh-my-opencode/isolation-core"

import { createIsolationRuntime, prepareIsolation, type IsolationRuntime } from "../isolation"
import type { TaskRecord } from "../state"
import type { TaskRecordStore } from "../store"
import { createTaskLifecycle } from "./create"
import type { ProcessSignaller } from "./port"
import { FakeRegistry, cleanupProjects, seedRecord, settings, tempStore } from "./__fixtures__/lifecycle-fakes"
import { cleanupIsolationProjects, tempGitRepo } from "../manager/__fixtures__/isolation-fakes"
import { NO_HOST_ENDPOINT } from "./host-session"

afterEach(() => {
  cleanupProjects()
  cleanupIsolationProjects()
})

const hostPid = 4242
const now = () => 9_000_000

type ProbeAnswers = {
  readonly pids?: ReadonlyMap<number, OwnerStatus>
  readonly sessions?: ReadonlyMap<string, OwnerStatus>
}

function fakeProbe(answers: ProbeAnswers): OwnerProbe {
  return {
    pidAlive: (pid) => answers.pids?.get(pid) ?? "dead",
    hostSessionAlive: async (socket) => answers.sessions?.get(socket) ?? "dead",
  }
}

function makeLifecycle(
  store: TaskRecordStore,
  options: {
    readonly homeDir: string
    readonly probe: OwnerProbe
    readonly alive?: Set<number>
    readonly isolation?: IsolationRuntime
    readonly config?: ReturnType<typeof settings>
  },
) {
  const alive = options.alive ?? new Set<number>()
  const signaller: ProcessSignaller = {
    isAlive: (pid) => alive.has(pid),
    signal: (pid) => {
      alive.delete(pid)
    },
  }
  return createTaskLifecycle({
    hostEndpoint: NO_HOST_ENDPOINT,
    store,
    registry: new FakeRegistry(),
    config: options.config ?? settings(),
    hostPid,
    now,
    signaller,
    orphanKillDelayMs: 0,
    isolation: options.isolation ?? createIsolationRuntime({ homeDir: options.homeDir }),
    isolationProbe: options.probe,
    respawn: async () => ({ ok: false, disposition: "unrecoverable", code: "spawn_spec_unavailable", reason: "never" }),
    reattach: async () => ({ ok: true }),
  })
}

function seedClone(root: string, name: string, marker: Record<string, unknown> | null): string {
  const path = join(root, name)
  mkdirSync(join(path, "m"), { recursive: true })
  writeFileSync(join(path, ".omo-isolation-backend.json"), JSON.stringify({ backend: "rcopy" }))
  if (marker !== null) writeFileSync(join(path, ".omo-isolation-owner.json"), JSON.stringify(marker))
  writeFileSync(join(path, ".omo-isolation-saved"), JSON.stringify({ patches: [] }))
  return path
}

function marker(id: string, host: number, child?: Record<string, unknown>, host_name = hostname()) {
  return {
    id,
    hostname: host_name,
    created_at: 1,
    host: { pid: host, start_identity: null },
    ...(child === undefined ? {} : { child }),
  }
}

describe("startup isolation reclamation", () => {
  test("#given a host died between publishing a clone and recording it #when a session starts #then the clone that never ran is reclaimed", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const prepared = await prepareIsolation({
      runtime: createIsolationRuntime({ homeDir: fixture.homeDir }),
      cwd: fixture.repoRoot,
      taskId: "st_40000002",
      stateDir: store.stateDir,
      backend: "rcopy",
      mode: "patch",
      apply: true,
      hostPid: 5001,
    })
    if (!prepared.ok) throw new Error(prepared.reason)

    // when
    await makeLifecycle(store, { homeDir: fixture.homeDir, probe: fakeProbe({}) }).reconcileOnSessionStart("s1")

    // then
    expect(existsSync(prepared.handle.baseDir)).toBe(false)
  })

  test("#given stale clones of many owner kinds #when a session starts #then only the provably dead ones are reclaimed", async () => {
    const fixture = tempGitRepo()
    const store = tempStore()
    const wt = join(fixture.homeDir, ".omo", "wt")
    mkdirSync(wt, { recursive: true })

    const deadHost = seedClone(wt, "t0000000001", marker("t0000000001", 5001))
    const liveHost = seedClone(wt, "t0000000002", marker("t0000000002", 5002))
    const liveChildPid = seedClone(
      wt,
      "t0000000003",
      marker("t0000000003", 5001, { kind: "process", pid: 5003, start_identity: null }),
    )
    const liveSession = seedClone(
      wt,
      "t0000000004",
      marker("t0000000004", 5001, { kind: "host-session", socket: "sock-alive", session_path: "/s/a" }),
    )
    const unknownSession = seedClone(
      wt,
      "t0000000005",
      marker("t0000000005", 5001, { kind: "host-session", socket: "sock-unknown", session_path: "/s/u" }),
    )
    const deadSession = seedClone(
      wt,
      "t0000000006",
      marker("t0000000006", 5001, { kind: "host-session", socket: "sock-dead", session_path: "/s/d" }),
    )
    const retained = seedClone(wt, "t0000000007.retained-1700000000-abc", marker("t0000000007", 5001))
    const foreign = seedClone(wt, "t0000000008", marker("t0000000008", 5001, undefined, "some-other-box"))
    const creatingAlive = seedClone(wt, "t0000000009.creating-5002", marker("t0000000009", 5002))

    const lifecycle = makeLifecycle(store, {
      homeDir: fixture.homeDir,
      probe: fakeProbe({
        pids: new Map<number, OwnerStatus>([
          [5001, "dead"],
          [5002, "alive"],
          [5003, "alive"],
        ]),
        sessions: new Map<string, OwnerStatus>([
          ["sock-alive", "alive"],
          ["sock-unknown", "unknown"],
          ["sock-dead", "dead"],
        ]),
      }),
    })

    await lifecycle.reconcileOnSessionStart("session-resumed")

    expect(existsSync(deadHost)).toBe(false)
    expect(existsSync(deadSession)).toBe(false)
    for (const kept of [liveHost, liveChildPid, liveSession, unknownSession, retained, foreign, creatingAlive]) {
      expect(existsSync(kept)).toBe(true)
    }
  })

  test("#given a host that crashed mid-run #when the next session starts #then the isolated delta is salvaged as artifacts and never auto-merged", async () => {
    const fixture = tempGitRepo()
    const store = tempStore()
    const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
    const baseline = await runtime.captureBaseline(fixture.repoRoot)
    const handle = await runtime.ensure({ repoRoot: fixture.repoRoot, id: "st_30000001", preferred: "auto" })
    writeFileSync(join(handle.mergedDir, "crashed.txt"), "work in flight\n")

    const baselineDir = join(store.stateDir, "isolation", "st_30000001")
    mkdirSync(baselineDir, { recursive: true })
    writeFileSync(join(baselineDir, "baseline.json"), JSON.stringify(baseline))

    const seeded = seedRecord(store, {
      task_id: "st_30000001",
      status: "running",
      residency_state: "resident",
      host_pid: 9999,
    })
    const record: TaskRecord = {
      ...seeded,
      isolation: {
        backend: handle.backend,
        merged_dir: handle.mergedDir,
        base_dir: handle.baseDir,
        mode: "patch",
        apply: true,
      },
    }
    store.replace(record)

    const lifecycle = makeLifecycle(store, {
      homeDir: fixture.homeDir,
      probe: fakeProbe({ pids: new Map<number, OwnerStatus>([[9999, "dead"]]) }),
    })

    await lifecycle.reconcileOnSessionStart("session-resumed")

    const settled = store.load("st_30000001")
    expect(settled?.status).toBe("lost")
    expect(settled?.isolation?.merge_result?.kind).toBe("retained")
    expect(settled?.isolation?.merge_result?.reason).toBe("host_crashed")
    const patchPath = settled?.isolation?.merge_result?.patchPath ?? ""
    expect(existsSync(patchPath)).toBe(true)
    expect(readFileSync(patchPath, "utf8")).toContain("crashed.txt")
    expect(existsSync(join(fixture.repoRoot, "crashed.txt"))).toBe(false)
  })
})

function failingCapture(homeDir: string): IsolationRuntime {
  return {
    ...createIsolationRuntime({ homeDir }),
    captureDelta: async () => {
      throw new Error("capture broke")
    },
  }
}

/** A record whose isolated child ran under a host that is gone, with work only the clone holds. */
async function seedCrashedRun(
  fixture: ReturnType<typeof tempGitRepo>,
  store: TaskRecordStore,
  overrides: { readonly updated_at?: string; readonly childPid?: number } = {},
): Promise<string> {
  const id = "st_40000001"
  const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
  const baseline = await runtime.captureBaseline(fixture.repoRoot)
  const handle = await runtime.ensure({
    repoRoot: fixture.repoRoot,
    id,
    preferred: "auto",
    owner: {
      host: { pid: 9999 },
      ...(overrides.childPid === undefined ? {} : { child: { kind: "process" as const, pid: overrides.childPid } }),
    },
  })
  writeFileSync(join(handle.mergedDir, "only-copy.txt"), "work\n")
  const baselineDir = join(store.stateDir, "isolation", id)
  mkdirSync(baselineDir, { recursive: true })
  writeFileSync(join(baselineDir, "baseline.json"), JSON.stringify(baseline))
  const seeded = seedRecord(store, {
    task_id: id,
    status: "lost",
    residency_state: "persisted_only",
    ...(overrides.updated_at === undefined ? {} : { updated_at: overrides.updated_at }),
  })
  store.replace({
    ...seeded,
    isolation: {
      backend: handle.backend,
      merged_dir: handle.mergedDir,
      base_dir: handle.baseDir,
      mode: "patch",
      apply: true,
    },
  })
  return handle.baseDir
}

function rootPatchOf(store: TaskRecordStore): string {
  return join(store.stateDir, "isolation", "st_40000001", "root.patch")
}

/** The record of a capture that landed as a patch and was never applied. */
function recordCapture(store: TaskRecordStore, patchPath: string): void {
  const record = store.load("st_40000001")
  if (record?.isolation === undefined) throw new Error("record was not seeded")
  store.replace({
    ...record,
    isolation: {
      ...record.isolation,
      merge_result: { kind: "retained", changesApplied: false, duration_ms: 1, patchPath },
    },
  })
}

describe("an isolated clone that is the only copy of the work", () => {
  test("#given the work could not be captured #when later sessions of this and another project start #then the clone stays", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store)
    const options = { homeDir: fixture.homeDir, probe: fakeProbe({}) }
    await makeLifecycle(store, { ...options, isolation: failingCapture(fixture.homeDir) }).reconcileOnSessionStart("s1")

    // when
    await makeLifecycle(store, options).reconcileOnSessionStart("s2")
    await makeLifecycle(tempStore(), options).reconcileOnSessionStart("other-project")

    // then
    expect(store.load("st_40000001")?.isolation?.merge_result?.error).toBe("capture broke")
    expect(readFileSync(join(clone, "m", "only-copy.txt"), "utf8")).toBe("work\n")
  })

  test("#given a clone whose record has not been judged #when another project's session starts #then the clone stays", async () => {
    // given
    const fixture = tempGitRepo()
    const clone = await seedCrashedRun(fixture, tempStore())

    // when
    await makeLifecycle(tempStore(), { homeDir: fixture.homeDir, probe: fakeProbe({}) }).reconcileOnSessionStart(
      "other",
    )

    // then
    expect(existsSync(clone)).toBe(true)
  })

  test("#given the child of a stopped task still runs #when a session starts #then its work is not captured yet", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store, { childPid: 777 })

    // when
    const probe = fakeProbe({ pids: new Map<number, OwnerStatus>([[777, "alive"]]) })
    await makeLifecycle(store, { homeDir: fixture.homeDir, probe }).reconcileOnSessionStart("s1")

    // then
    expect(store.load("st_40000001")?.isolation?.merge_result).toBeUndefined()
    expect(existsSync(clone)).toBe(true)
  })

  test("#given an unmarked clone whose record says its work was saved #when a session starts #then the clone stays and is listed", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store)
    writeFileSync(rootPatchOf(store), "captured work\n")
    recordCapture(store, rootPatchOf(store))
    const isolation = createIsolationRuntime({ homeDir: fixture.homeDir })
    const listed: string[] = []

    // when
    await makeLifecycle(store, {
      homeDir: fixture.homeDir,
      probe: fakeProbe({}),
      isolation: {
        ...isolation,
        sweep: async (...args) => {
          const swept = await isolation.sweep(...args)
          listed.push(...swept.kept)
          return swept
        },
      },
    }).reconcileOnSessionStart("s1")

    // then
    expect(listed).toContain(clone)
    expect(existsSync(clone)).toBe(true)
  })

  test("#given the record names a patch that is not there #when a session starts #then the clone stays", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store)
    recordCapture(store, rootPatchOf(store))

    // when
    await makeLifecycle(store, { homeDir: fixture.homeDir, probe: fakeProbe({}) }).reconcileOnSessionStart("s1")

    // then
    expect(existsSync(clone)).toBe(true)
  })

  test("#given a saved mark whose patch was cut short #when a session starts #then the clone stays", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store)
    writeFileSync(rootPatchOf(store), "captured work\n")
    await markIsolationSaved(clone, [{ path: rootPatchOf(store), size: "captured work\n".length }])
    writeFileSync(rootPatchOf(store), "captured")
    recordCapture(store, rootPatchOf(store))

    // when
    await makeLifecycle(store, { homeDir: fixture.homeDir, probe: fakeProbe({}) }).reconcileOnSessionStart("s1")

    // then
    expect(existsSync(clone)).toBe(true)
  })

  test("#given a host died after marking the capture and before recording it #when a session starts #then the capture is recorded and not taken again", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store)
    writeFileSync(rootPatchOf(store), "first capture\n")
    const captured = { kind: "retained", changesApplied: false, duration_ms: 1, patchPath: rootPatchOf(store) }
    await markIsolationSaved(clone, [{ path: rootPatchOf(store), size: "first capture\n".length }], captured)

    // when
    await makeLifecycle(store, { homeDir: fixture.homeDir, probe: fakeProbe({}) }).reconcileOnSessionStart("s1")

    // then
    expect(readFileSync(rootPatchOf(store), "utf8")).toBe("first capture\n")
    expect(store.load("st_40000001")?.isolation?.merge_result).toMatchObject(captured)
  })

  test("#given a repository the child made #when the crashed run is salvaged #then the clone stays and the record names it", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store)
    Bun.spawnSync(["git", "init", join(clone, "m", "made-here")])
    const options = { homeDir: fixture.homeDir, probe: fakeProbe({}) }

    // when
    await makeLifecycle(store, options).reconcileOnSessionStart("s1")
    await makeLifecycle(store, options).reconcileOnSessionStart("s2")

    // then
    expect(store.load("st_40000001")?.isolation?.merge_result?.error).toContain("made-here")
    expect(existsSync(clone)).toBe(true)
  })

  test("#given an expired record whose work was never captured #when expiry runs #then the record and clone stay", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store, { updated_at: "1970-01-01T00:00:00.000Z" })
    const lifecycle = makeLifecycle(store, {
      homeDir: fixture.homeDir,
      probe: fakeProbe({}),
      config: settings({ ttl_ms: 1000 }),
    })

    // when
    const result = await lifecycle.cleanupExpiredRecords()

    // then
    expect(result.deleted).toEqual([])
    expect(existsSync(clone)).toBe(true)
  })

  test("#given an expiry another process began and died in #when the next sweep takes it over #then the clone stays", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store, { updated_at: "1970-01-01T00:00:00.000Z" })
    store.tombstoneIfExpired("st_40000001", () => false, { pid: 31337, token: "dead-sweep" })
    const lifecycle = makeLifecycle(store, {
      homeDir: fixture.homeDir,
      probe: fakeProbe({}),
      config: settings({ ttl_ms: 1000 }),
    })

    // when
    const result = await lifecycle.cleanupExpiredRecords()

    // then
    expect(result.deleted).toEqual(["st_40000001"])
    expect(existsSync(clone)).toBe(true)
  })

  test("#given a clone kept after a failed capture #when its record expires #then the clone stays", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store, { updated_at: "1970-01-01T00:00:00.000Z" })
    const lifecycle = makeLifecycle(store, {
      homeDir: fixture.homeDir,
      probe: fakeProbe({}),
      isolation: failingCapture(fixture.homeDir),
      config: settings({ ttl_ms: 1000 }),
    })
    await lifecycle.reconcileOnSessionStart("s1")

    // when
    const result = await lifecycle.cleanupExpiredRecords()

    // then
    expect(result.deleted).toEqual(["st_40000001"])
    expect(readFileSync(join(clone, "m", "only-copy.txt"), "utf8")).toBe("work\n")
  })

  test("#given an expired record whose patch is on disk #when expiry runs #then only the record goes", async () => {
    // given
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = await seedCrashedRun(fixture, store, { updated_at: "1970-01-01T00:00:00.000Z" })
    writeFileSync(rootPatchOf(store), "captured work\n")
    recordCapture(store, rootPatchOf(store))
    const lifecycle = makeLifecycle(store, {
      homeDir: fixture.homeDir,
      probe: fakeProbe({}),
      config: settings({ ttl_ms: 1000 }),
    })

    // when
    const result = await lifecycle.cleanupExpiredRecords()

    // then
    expect(result.deleted).toEqual(["st_40000001"])
    expect(existsSync(clone)).toBe(true)
    expect(existsSync(rootPatchOf(store))).toBe(true)
  })
})
