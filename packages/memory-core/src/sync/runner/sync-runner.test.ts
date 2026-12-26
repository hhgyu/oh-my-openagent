import { afterEach, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { existsSync, type FSWatcher } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildIdentityPaths } from "../../identity/layout"
import type { DeviceSync, EngineStatus, OpenDeviceSyncOptions, SyncSession } from "../engine"
import { watchHeadLog } from "../engine/watch-head-log"

import {
  SYNC_CLOSE_WAIT_EXCEEDED,
  SYNC_IDLE_NO_DEVICE_SESSION,
  SYNC_IDLE_NOT_JOINED,
  SYNC_IDLE_TURNED_OFF,
  SYNC_UNAVAILABLE,
  createSyncRunner,
} from "./sync-runner"
import { SyncSessionDeferredError } from "./sync-session-deferred"
import { remainingTestTime } from "../../../../../test-support/test-deadline"

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function identity() {
  const root = await mkdtemp(join(tmpdir(), "omo-sync-runner-"))
  dirs.push(root)
  const paths = buildIdentityPaths(root, "agent")
  await mkdir(join(paths.repo, ".git", "logs"), { recursive: true })
  await writeFile(join(paths.repo, ".git", "logs", "HEAD"), "")
  return paths
}

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined }
const session = {} as SyncSession
const noRuntime = () => Promise.reject(new Error("the engine sidecar is not loaded in this test"))

function fakeOpen() {
  const opened: string[] = []
  const closed: string[] = []
  const started: string[] = []
  let commits = 0
  const open = async (o: { repoDir: string }): Promise<DeviceSync> => {
    opened.push(o.repoDir)
    return {
      engine: { start: () => started.push(o.repoDir) } as unknown as DeviceSync["engine"],
      status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
      notifyLocalCommit: () => {
        commits += 1
      },
      close: async () => {
        closed.push(o.repoDir)
      },
    }
  }
  return { open, opened, closed, started, commits: () => commits }
}

test("sessions sharing a repository share one engine, started once and closed with the last session", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => session,
    open: fake.open,
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  await runner.acquire("agent", paths, { enabled: true })
  expect([fake.opened, fake.started]).toEqual([[paths.repo], [paths.repo]])
  await runner.release(paths.repo)
  expect(fake.closed).toEqual([])
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  await runner.release(paths.repo)
  expect(fake.closed).toEqual([paths.repo])
  expect(await runner.status(paths.repo)).toBeNull()
})

test("without a device session the production runner is a no-op: one typed idle line, no engine, nothing written", async () => {
  const paths = await identity()
  const lines: string[] = []
  const recording = {
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(`warn ${m}`),
    error: (m: string) => lines.push(`error ${m}`),
  }
  const runner = createSyncRunner({ loadRuntime: noRuntime, logger: recording })
  await runner.acquire("agent", paths, { enabled: true })
  await runner.acquire("agent", paths, { enabled: true })
  expect(lines).toEqual([SYNC_IDLE_NO_DEVICE_SESSION])
  expect(await runner.status(paths.repo)).toBeNull()
  expect(existsSync(join(paths.repo, ".git", "omo-sync"))).toBe(false)
  await runner.release(paths.repo)
  await runner.release(paths.repo)
})

test("memory.sync.enabled false, or no signed-in device session, opens nothing", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const off = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => session,
    open: fake.open,
    watchHead: () => () => undefined,
  })
  await off.acquire("agent", paths, { enabled: false })
  const signedOut = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => null,
    open: fake.open,
    watchHead: () => () => undefined,
  })
  await signedOut.acquire("agent", paths, { enabled: true })
  expect(fake.opened).toEqual([])
  expect(await signedOut.status(paths.repo)).toBeNull()
  await signedOut.release(paths.repo)
})

test("a commit seen by the HEAD reflog watch starts a local-commit cycle, and one cycle follows arming", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  let onChange: () => void = () => undefined
  let watched = ""
  let closed = false
  const runner = createSyncRunner({
    logger,
    resolveSession: async () => session,
    loadRuntime: async () => ({
      openDeviceSync: fake.open,
      watchHeadLog: (gitDir, listener, warn) =>
        watchHeadLog(gitDir, listener, warn, (path, _options, fire) => {
          watched = path
          onChange = fire
          return Object.assign(new EventEmitter(), {
            close: () => {
              closed = true
            },
          }) as unknown as FSWatcher
        }),
    }),
  })
  await runner.acquire("agent", paths, { enabled: true })
  expect(watched).toBe(join(paths.repo, ".git", "logs", "HEAD"))
  expect(fake.commits()).toBe(1)
  onChange()
  expect(fake.commits()).toBe(2)
  await runner.release(paths.repo)
  expect(closed).toBe(true)
})

test("watchHeadLog reports a missing reflog instead of silently never firing", () => {
  const warnings: string[] = []
  const stop = watchHeadLog(
    "/nonexistent/.git",
    () => undefined,
    (m) => warnings.push(m),
  )
  stop()
  expect(warnings).toHaveLength(1)
})

test("a missing sync sidecar leaves the runner idle with a typed sync-unavailable status, not a crash", async () => {
  const paths = await identity()
  const warned: { message: string; code: unknown }[] = []
  const errors: string[] = []
  const missing = Object.assign(new Error("Cannot find module '#omo-memory-sync-runtime'"), {
    code: "ERR_MODULE_NOT_FOUND",
  })
  const runner = createSyncRunner({
    logger: {
      info: () => undefined,
      warn: (message: string, meta?: Record<string, unknown>) => warned.push({ message, code: meta?.code }),
      error: (message: string) => errors.push(message),
    },
    resolveSession: async () => session,
    loadRuntime: async () => {
      throw missing
    },
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  const status = await runner.status(paths.repo)
  expect(status?.kind).toBe(SYNC_UNAVAILABLE)
  expect(status !== null && "reason" in status ? status.reason : "").toContain("#omo-memory-sync-runtime")
  expect(warned.map((w) => w.code)).toEqual([SYNC_UNAVAILABLE])
  expect(errors).toEqual([])
  await runner.release(paths.repo)
})

test("a release followed at once by an acquire of the same repo waits for the close and keeps sync running", async () => {
  const paths = await identity()
  let leased = false
  const infos: string[] = []
  let started = 0
  const open = async (): Promise<DeviceSync | null> => {
    if (leased) return null
    leased = true
    return {
      engine: {
        start: () => {
          started += 1
        },
      } as unknown as DeviceSync["engine"],
      status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
      notifyLocalCommit: () => undefined,
      close: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        leased = false
      },
    }
  }
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger: { info: (m: string) => infos.push(m), warn: () => undefined, error: () => undefined },
    resolveSession: async () => session,
    open,
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  void runner.release(paths.repo)
  await runner.acquire("agent", paths, { enabled: true })
  expect(started).toBe(2)
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  expect(infos.filter((m) => m.includes("another OmO process"))).toEqual([])
  await runner.release(paths.repo)
})

test("an acquire waiting on a close that never finishes gives up after the bound with a clear error", async () => {
  const paths = await identity()
  const errors: { message: string; code: unknown }[] = []
  let opens = 0
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: (message: string, meta?: Record<string, unknown>) => errors.push({ message, code: meta?.code }),
    },
    resolveSession: async () => session,
    open: async (): Promise<DeviceSync | null> => {
      opens += 1
      return {
        engine: { start: () => undefined } as unknown as DeviceSync["engine"],
        status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
        notifyLocalCommit: () => undefined,
        close: () => new Promise<void>(() => undefined),
      }
    },
    watchHead: () => () => undefined,
    closeWaitMs: 30,
  })
  await runner.acquire("agent", paths, { enabled: true })
  void runner.release(paths.repo)
  await runner.acquire("agent", paths, { enabled: true })
  expect(errors.map((e) => e.code)).toEqual([SYNC_CLOSE_WAIT_EXCEEDED])
  expect(errors[0]?.message).toContain("did not close")
  expect(opens).toBe(2)
})

test("the runner answers device names from the session its resolver returned, and nothing before a session exists", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => ({
      ...session,
      deviceName: (principal: string) => (principal === "device:dev-mini" ? "Mac mini" : undefined),
    }),
    open: fake.open,
    watchHead: () => () => undefined,
  })
  expect(runner.deviceName("device:dev-mini")).toBeUndefined()
  await runner.acquire("agent", paths, { enabled: true })
  expect(runner.deviceName("device:dev-mini")).toBe("Mac mini")
  expect(runner.deviceName("device:other")).toBeUndefined()
  await runner.release(paths.repo)
})

test("a running engine whose device signs out (or is revoked) closes and leaves the runner idle", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const lines: string[] = []
  let wentIdle: () => void = () => undefined
  const idle = new Promise<void>((resolve) => {
    wentIdle = resolve
  })
  const recording = {
    info: (m: string) => {
      lines.push(m)
      if (m === SYNC_IDLE_NO_DEVICE_SESSION) wentIdle()
    },
    warn: () => undefined,
    error: () => undefined,
  }
  let endSignIn: () => void = () => undefined
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger: recording,
    resolveSession: async () => ({
      ...session,
      onEnded: (notify) => {
        endSignIn = notify
      },
    }),
    open: fake.open,
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  expect(fake.opened).toEqual([paths.repo])
  endSignIn()
  await Promise.race([
    idle,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("waited out the test budget for the runner to go idle after sign-out")),
        remainingTestTime(),
      ),
    ),
  ])
  expect(fake.closed).toEqual([paths.repo])
  expect(await runner.status(paths.repo)).toBeNull()
  expect(lines).toEqual([SYNC_IDLE_NO_DEVICE_SESSION])
  await runner.release(paths.repo)
  expect(fake.closed).toEqual([paths.repo])
})

test("the runner reports a status change with the repository it belongs to (omo #10637 review L2)", async () => {
  const paths = await identity()
  let forwarded: (() => void) | undefined
  const changed: string[] = []
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => session,
    onStatusChange: (repo) => changed.push(repo),
    open: async (o) => {
      forwarded = o.onStatusChange
      return {
        engine: { start: () => undefined } as unknown as DeviceSync["engine"],
        status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
        notifyLocalCommit: () => undefined,
        close: async () => undefined,
      }
    },
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  forwarded?.()
  expect(changed).toEqual([paths.repo])
  await runner.release(paths.repo)
})

test("a failed sync cycle the engine logs at warn reaches the logger's warn; routine engine lines stay at info (#13635)", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const lines: string[] = []
  let engineLog: OpenDeviceSyncOptions["log"]
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger: {
      info: (message: string) => lines.push(`info ${message}`),
      warn: (message: string) => lines.push(`warn ${message}`),
      error: () => undefined,
    },
    resolveSession: async () => session,
    open: async (options) => {
      engineLog = options.log
      return fake.open(options)
    },
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })

  engineLog?.("sync cycle failed during push: SyncHttpError", "warn")
  engineLog?.("sync: journal retired")

  expect(lines).toContain("warn sync cycle failed during push: SyncHttpError")
  expect(lines).toContain("info sync: journal retired")
})

test("#given an engine idled by a turn-off #when sessions open before and after another OmO process turns sync on again #then the first one after it starts one fresh engine", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const lines: string[] = []
  let off = false
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger: { ...logger, info: (line: string) => lines.push(line) },
    resolveSession: async () => (off ? { idle: "sync_off" } : { ...session, turnedOff: async () => off }),
    open: fake.open,
    watchHead: () => () => undefined,
  })
  const bind = () => runner.acquire("agent", paths, { enabled: true })
  await bind()
  off = true
  await runner.idleTurnedOff()

  await bind()
  expect(await runner.status(paths.repo)).toBeNull()
  expect(fake.opened).toEqual([paths.repo])
  expect(lines).toEqual([SYNC_IDLE_TURNED_OFF])

  off = false
  await bind()
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  await bind()
  expect(fake.opened).toEqual([paths.repo, paths.repo])
  expect(fake.closed).toEqual([paths.repo])
  for (let session = 0; session < 4; session += 1) await runner.release(paths.repo)
  expect(fake.closed).toEqual([paths.repo, paths.repo])
})

test("#given a start that is told sync is off #when another session opened before the answer and sync is on again #then that session starts the engine", async () => {
  const paths = await identity()
  const fake = fakeOpen()
  const firstAnswer = Promise.withResolvers<{ readonly idle: string }>()
  const answers: Promise<{ readonly idle: string } | SyncSession>[] = [firstAnswer.promise, Promise.resolve(session)]
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => (await answers.shift()) ?? null,
    open: fake.open,
    watchHead: () => () => undefined,
  })
  const binds = [1, 2].map(() => runner.acquire("agent", paths, { enabled: true }))
  firstAnswer.resolve({ idle: "sync_off" })
  await Promise.all(binds)
  expect(fake.opened).toEqual([paths.repo])
  expect(answers).toEqual([])
  await runner.release(paths.repo)
  await runner.release(paths.repo)
  expect(fake.closed).toEqual([paths.repo])
})

/** A device with one running engine whose sync switch the test can turn off, as `omo sync disable` would. */
async function switchableDevice(onStatusChange?: (repo: string) => void) {
  const paths = await identity()
  let off = false
  const closed: string[] = []
  const lines: string[] = []
  const engineChanges: (() => void)[] = []
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger: { info: (m: string) => lines.push(m), warn: () => undefined, error: () => undefined },
    resolveSession: async () => ({ ...session, turnedOff: async () => off }),
    open: async (o: OpenDeviceSyncOptions): Promise<DeviceSync> => {
      if (o.onStatusChange !== undefined) engineChanges.push(o.onStatusChange)
      return {
        engine: { start: () => undefined } as unknown as DeviceSync["engine"],
        status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
        notifyLocalCommit: () => undefined,
        close: async () => {
          closed.push(o.repoDir)
        },
      }
    },
    watchHead: () => () => undefined,
    ...(onStatusChange === undefined ? {} : { onStatusChange }),
  })
  await runner.acquire("agent", paths, { enabled: true })
  return {
    paths,
    runner,
    closed,
    lines,
    turnOff: () => {
      off = true
    },
    turnOn: () => {
      off = false
    },
    engineStatusChanged: () => {
      for (const changed of engineChanges) changed()
    },
  }
}

test("#given a running engine #when this device's sync is turned off and the runner is told #then the engine closes, the repo reads as not syncing and its session still releases", async () => {
  const d = await switchableDevice()
  d.turnOff()
  await d.runner.idleTurnedOff()
  expect(d.closed).toEqual([d.paths.repo])
  expect(await d.runner.status(d.paths.repo)).toBeNull()
  expect(d.lines).toEqual([SYNC_IDLE_TURNED_OFF])
  await d.runner.release(d.paths.repo)
  expect(d.closed).toEqual([d.paths.repo])
})

test("#given a running engine whose switch is still on #when the runner is told to idle turned-off devices #then the engine keeps running", async () => {
  const d = await switchableDevice()
  await d.runner.idleTurnedOff()
  expect(d.closed).toEqual([])
  expect(await d.runner.status(d.paths.repo)).toEqual({ kind: "never_synced" })
  await d.runner.release(d.paths.repo)
})

test("#given a running engine #when its status changes after another OmO process turned this device off #then it goes idle before the change is reported", async () => {
  const reported = Promise.withResolvers<string>()
  const d = await switchableDevice((repo) => reported.resolve(repo))
  d.turnOff()
  d.engineStatusChanged()
  expect(await reported.promise).toBe(d.paths.repo)
  expect(d.closed).toEqual([d.paths.repo])
  expect(await d.runner.status(d.paths.repo)).toBeNull()
  await d.runner.release(d.paths.repo)
})

test("#given a running engine whose switch is on #when its status changes #then it keeps running and the change is reported", async () => {
  const reported = Promise.withResolvers<string>()
  const d = await switchableDevice((repo) => reported.resolve(repo))
  d.engineStatusChanged()
  expect(await reported.promise).toBe(d.paths.repo)
  expect(d.closed).toEqual([])
  expect(await d.runner.status(d.paths.repo)).toEqual({ kind: "never_synced" })
  await d.runner.release(d.paths.repo)
})

test.each([
  ["sync_off", SYNC_IDLE_TURNED_OFF],
  ["no_pin", SYNC_IDLE_NOT_JOINED],
] as const)(
  "#given a session resolver that answers idle for %s #when a session binds #then the runner logs why in that reason's own words",
  async (reason, line) => {
    const paths = await identity()
    const lines: string[] = []
    const runner = createSyncRunner({
      loadRuntime: noRuntime,
      logger: { info: (m: string) => lines.push(m), warn: () => undefined, error: () => undefined },
      resolveSession: async () => ({ idle: reason }),
    })
    await runner.acquire("agent", paths, { enabled: true })
    expect(lines).toEqual([line])
    expect(await runner.status(paths.repo)).toBeNull()
    await runner.release(paths.repo)
  },
)

test("#given a running engine #when the runner idles it because this device was turned off #then the change is reported for its repo, and a device still on reports nothing", async () => {
  const reported: string[] = []
  const d = await switchableDevice((repo) => reported.push(repo))
  await d.runner.idleTurnedOff()
  expect(reported).toEqual([])
  d.turnOff()
  await d.runner.idleTurnedOff()
  expect(reported).toEqual([d.paths.repo])
  // Already idle: a second call closes nothing and reports nothing.
  await d.runner.idleTurnedOff()
  expect(reported).toEqual([d.paths.repo])
  expect(d.closed).toEqual([d.paths.repo])
  await d.runner.release(d.paths.repo)
})

test("#given an engine idled because this device was turned off #when sync is turned on again and the runner resumes #then a fresh engine runs for the still-held repo and the change is reported", async () => {
  const reported: string[] = []
  const d = await switchableDevice((repo) => reported.push(repo))
  d.turnOff()
  await d.runner.idleTurnedOff()
  expect(await d.runner.status(d.paths.repo)).toBeNull()
  d.turnOn()
  await d.runner.resumeIdle()
  expect(await d.runner.status(d.paths.repo)).toEqual({ kind: "never_synced" })
  expect(reported).toEqual([d.paths.repo, d.paths.repo])
  // A running engine is left alone: resuming again opens nothing new.
  await d.runner.resumeIdle()
  expect(reported).toEqual([d.paths.repo, d.paths.repo])
  await d.runner.release(d.paths.repo)
  expect(d.closed).toEqual([d.paths.repo, d.paths.repo])
})

test("#given a held repo whose device is still off #when the runner resumes #then it stays idle and reports nothing", async () => {
  const reported: string[] = []
  const paths = await identity()
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    resolveSession: async () => ({ idle: "sync_off" }),
    onStatusChange: (repo) => reported.push(repo),
  })
  await runner.acquire("agent", paths, { enabled: true })
  await runner.resumeIdle()
  expect(await runner.status(paths.repo)).toBeNull()
  expect(reported).toEqual([])
  await runner.release(paths.repo)
})

/** The runner's timers held until the test fires them by delay, so no test waits on real time. */
function manualTimers() {
  const armed: { ms: number; run: (() => void) | null }[] = []
  return {
    timers: {
      setTimeout: (run: () => void, ms: number) => {
        armed.push({ ms, run })
        return armed.length as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: (handle: ReturnType<typeof setTimeout> | undefined) => {
        const entry = handle === undefined ? undefined : armed[Number(handle) - 1]
        if (entry !== undefined) entry.run = null
      },
    },
    armed: (ms: number) => armed.filter((t) => t.ms === ms && t.run !== null).length,
    fire: (ms: number, count?: number) => {
      for (const t of armed.filter((entry) => entry.ms === ms && entry.run !== null).slice(0, count)) {
        const run = t.run
        t.run = null
        run?.()
      }
    },
  }
}

test("#given an engine whose turn-off close is still pending #when sync is turned on again #then the resumed engine opens only after that close (#14148 L1)", async () => {
  const paths = await identity()
  let off = false
  let opens = 0
  const secondOpen = Promise.withResolvers<"opened">()
  const closeWaitArmed = Promise.withResolvers<"waiting">()
  const close = Promise.withResolvers<void>()
  const closeStarted = Promise.withResolvers<void>()
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => ({ ...session, turnedOff: async () => off }),
    open: async (): Promise<DeviceSync> => {
      opens += 1
      if (opens === 2) secondOpen.resolve("opened")
      return {
        engine: { start: () => undefined } as unknown as DeviceSync["engine"],
        status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
        notifyLocalCommit: () => undefined,
        close: () => {
          closeStarted.resolve()
          return close.promise
        },
      }
    },
    watchHead: () => () => undefined,
    closeWaitMs: 7_000,
    timers: {
      setTimeout: (_run, ms) => {
        if (ms === 7_000) closeWaitArmed.resolve("waiting")
        return 0 as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: () => undefined,
    },
  })
  await runner.acquire("agent", paths, { enabled: true })
  off = true
  const idled = runner.idleTurnedOff()
  await closeStarted.promise
  off = false
  const resumed = runner.resumeIdle()
  expect(await Promise.race([secondOpen.promise, closeWaitArmed.promise])).toBe("waiting")
  expect(opens).toBe(1)
  close.resolve()
  await Promise.all([idled, resumed])
  expect(opens).toBe(2)
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
})

test("#given a held repo waiting on its own deferred retry #when sync is turned on again #then resumeIdle leaves it to that retry (#14148 L2)", async () => {
  const paths = await identity()
  const clock = manualTimers()
  let reads = 0
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => {
      reads += 1
      throw new SyncSessionDeferredError("the memory repository has no first commit yet.", undefined)
    },
    watchHead: () => () => undefined,
    deferredRetryMs: 15_000,
    timers: clock.timers,
  })
  await runner.acquire("agent", paths, { enabled: true })
  expect(clock.armed(15_000)).toBe(1)
  await runner.resumeIdle()
  expect(reads).toBe(1)
  expect(clock.armed(15_000)).toBe(1)
  clock.fire(15_000)
  expect(reads).toBe(2)
})

test("#given a start replaced at its deadline whose replacement runs #when the device is turned off and on again #then resumeIdle relaunches the repo (#14148 review L1)", async () => {
  const paths = await identity()
  const clock = manualTimers()
  let off = false
  let reads = 0
  const opened: string[] = []
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => {
      reads += 1
      if (reads === 1) return new Promise<never>(() => undefined)
      return { ...session, turnedOff: async () => off }
    },
    open: async (o: OpenDeviceSyncOptions): Promise<DeviceSync> => {
      opened.push(o.repoDir)
      return {
        engine: { start: () => undefined } as unknown as DeviceSync["engine"],
        status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
        notifyLocalCommit: () => undefined,
        close: async () => undefined,
      }
    },
    watchHead: () => () => undefined,
    startPassDeadlineMs: 1_000,
    deferredRetryMs: 2_000,
    timers: clock.timers,
  })
  const acquired = runner.acquire("agent", paths, { enabled: true })
  clock.fire(1_000)
  await acquired
  clock.fire(2_000)
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  off = true
  await runner.idleTurnedOff()
  expect(await runner.status(paths.repo)).toBeNull()
  off = false
  await runner.resumeIdle()
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  expect(opened).toEqual([paths.repo, paths.repo])
})

/** An engine whose close settles only when the test says so. */
function slowCloseOpener() {
  const close = Promise.withResolvers<void>()
  const closeStarted = Promise.withResolvers<void>()
  const state = { opens: 0 }
  const open = async (): Promise<DeviceSync> => {
    state.opens += 1
    const first = state.opens === 1
    return {
      engine: { start: () => undefined } as unknown as DeviceSync["engine"],
      status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
      notifyLocalCommit: () => undefined,
      close: () => {
        if (!first) return Promise.resolve()
        closeStarted.resolve()
        return close.promise
      },
    }
  }
  return { close, closeStarted, open, state }
}

test("#given a parked engine still closing #when its last session leaves and another opens #then the new engine waits for that close", async () => {
  // given
  const paths = await identity()
  const clock = manualTimers()
  const engine = slowCloseOpener()
  let off = false
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => ({ ...session, turnedOff: async () => off }),
    open: engine.open,
    watchHead: () => () => undefined,
    closeWaitMs: 7_000,
    timers: clock.timers,
  })
  await runner.acquire("agent", paths, { enabled: true })
  off = true
  const idled = runner.idleTurnedOff()
  await engine.closeStarted.promise

  // when
  await runner.release(paths.repo)
  off = false
  const acquired = runner.acquire("agent", paths, { enabled: true })

  // then
  expect(clock.armed(7_000)).toBe(1)
  expect(engine.state.opens).toBe(1)
  engine.close.resolve()
  await Promise.all([idled, acquired])
  expect(engine.state.opens).toBe(2)
  await runner.release(paths.repo)
})

test("#given a parked engine whose close hangs #when a session binds #then it waits for that close once", async () => {
  // given
  const paths = await identity()
  const clock = manualTimers()
  const engine = slowCloseOpener()
  const errors: string[] = []
  let off = false
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger: { ...logger, error: (line: string) => void errors.push(line) },
    resolveSession: async () => ({ ...session, turnedOff: async () => off }),
    open: engine.open,
    watchHead: () => () => undefined,
    closeWaitMs: 7_000,
    timers: {
      setTimeout: (callback, ms) => {
        const handle = clock.timers.setTimeout(callback, ms)
        if (ms === 7_000) queueMicrotask(() => clock.fire(7_000))
        return handle
      },
      clearTimeout: clock.timers.clearTimeout,
    },
  })
  await runner.acquire("agent", paths, { enabled: true })
  off = true
  const idled = runner.idleTurnedOff()
  await engine.closeStarted.promise
  off = false

  // when
  await runner.acquire("agent", paths, { enabled: true })

  // then
  expect(errors.length).toBe(1)
  expect(engine.state.opens).toBe(2)
  engine.close.resolve()
  await idled
})

test("#given a session waiting for the previous close #when it ends first #then no engine is left running", async () => {
  // given
  const paths = await identity()
  const engine = slowCloseOpener()
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => session,
    open: engine.open,
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  const first = runner.release(paths.repo)
  await engine.closeStarted.promise

  // when
  const acquired = runner.acquire("agent", paths, { enabled: true })
  const second = runner.release(paths.repo)
  engine.close.resolve()
  await Promise.all([first, acquired, second])

  // then
  expect(engine.state.opens).toBe(1)
  expect(await runner.status(paths.repo)).toBeNull()
})

test("#given a session waiting for the previous close #when sync is turned off or read #then neither waits for that session's start", async () => {
  // given
  const paths = await identity()
  const engine = slowCloseOpener()
  const account = Promise.withResolvers<void>()
  let reads = 0
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => {
      reads += 1
      if (reads === 2) await account.promise
      return session
    },
    open: engine.open,
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })
  const released = runner.release(paths.repo)
  await engine.closeStarted.promise
  const acquired = runner.acquire("agent", paths, { enabled: true })

  // when
  const answers = Promise.all([runner.idleTurnedOff(), runner.resumeIdle(), runner.status(paths.repo)])
  engine.close.resolve()
  await released

  // then
  expect((await answers)[2]).toBeNull()
  account.resolve()
  await acquired
  expect(engine.state.opens).toBe(2)
  await runner.release(paths.repo)
})

test("#given a start that expired while waiting for the previous close #when that close ends #then it reads no account", async () => {
  // given
  const paths = await identity()
  const clock = manualTimers()
  const engine = slowCloseOpener()
  let reads = 0
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => {
      reads += 1
      return session
    },
    open: engine.open,
    watchHead: () => () => undefined,
    closeWaitMs: 7_000,
    startPassDeadlineMs: 1_000,
    deferredRetryMs: 2_000,
    timers: clock.timers,
  })
  await runner.acquire("agent", paths, { enabled: true })
  const first = runner.release(paths.repo)
  await engine.closeStarted.promise
  const acquired = runner.acquire("agent", paths, { enabled: true })

  // when
  clock.fire(1_000)
  await acquired
  const second = runner.release(paths.repo)
  engine.close.resolve()
  await Promise.all([first, second])
  // Every continuation the close released has run once the event loop reaches its next phase.
  await new Promise((resolve) => setImmediate(resolve))

  // then
  expect(reads).toBe(1)
})

test("#given a sign-out #when closing the engine fails #then the failure is logged instead of floating", async () => {
  // given
  const paths = await identity()
  const warned = Promise.withResolvers<string>()
  let end: (() => void) | undefined
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger: {
      ...logger,
      warn: (line: string) => {
        if (line.includes("sign-out")) warned.resolve(line)
      },
    },
    resolveSession: async () => ({
      ...session,
      onEnded: (notify: () => void) => {
        end = notify
      },
    }),
    open: async (): Promise<DeviceSync> => ({
      engine: { start: () => undefined } as unknown as DeviceSync["engine"],
      status: async (): Promise<EngineStatus> => ({ kind: "never_synced" }),
      notifyLocalCommit: () => undefined,
      close: async () => {
        throw new Error("close failed")
      },
    }),
    watchHead: () => () => undefined,
  })
  await runner.acquire("agent", paths, { enabled: true })

  // when
  end?.()

  // then
  expect(await warned.promise).toContain("sign-out")
})

test("#given an expired start and its retry both waiting for the previous close #when the expired one stops waiting #then the status still answers at once", async () => {
  // given
  const paths = await identity()
  const clock = manualTimers()
  const engine = slowCloseOpener()
  const runner = createSyncRunner({
    loadRuntime: noRuntime,
    logger,
    resolveSession: async () => session,
    open: engine.open,
    watchHead: () => () => undefined,
    closeWaitMs: 10_000,
    startPassDeadlineMs: 5_000,
    deferredRetryMs: 1_000,
    timers: clock.timers,
  })
  await runner.acquire("agent", paths, { enabled: true })
  const first = runner.release(paths.repo)
  await engine.closeStarted.promise
  const acquired = runner.acquire("agent", paths, { enabled: true })
  clock.fire(5_000)
  await acquired
  clock.fire(1_000)
  expect(clock.armed(10_000)).toBe(2)

  // when
  clock.fire(10_000, 1)
  await new Promise((resolve) => setImmediate(resolve))
  const blocked = new Promise<"blocked">((resolve) => setImmediate(() => resolve("blocked")))

  // then
  expect(await Promise.race([runner.status(paths.repo), blocked])).toBeNull()
  engine.close.resolve()
  await first
  await new Promise((resolve) => setImmediate(resolve))
  expect(await runner.status(paths.repo)).toEqual({ kind: "never_synced" })
  await runner.release(paths.repo)
})
