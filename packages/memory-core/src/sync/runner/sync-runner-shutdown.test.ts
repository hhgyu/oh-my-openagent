import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildIdentityPaths } from "../../identity/layout"
import { GIT_TEST_TIMEOUT, gitRepo, ManualClock } from "../engine/engine-harness.test-support"
import { FAKE_SPACE, FakeSealer, FakeVerifier } from "../engine/fake-crypto.test-support"
import { FakeSyncServer } from "../engine/fake-server.test-support"
import { type DeviceSync, openDeviceSync } from "../engine/open"
import {
  createSyncRunner,
  SYNC_CLOSE_WAIT_EXCEEDED,
  SYNC_SHUTDOWN_FLUSH_EXCEEDED,
  type SyncRunnerTimers,
} from "./sync-runner"

test.each(["accepted", "rejected"] as const)(
  "#given a final publication is pending before it is %s #when both deadlines expire #then a successor cannot write until the old lease closes",
  async (outcome) => {
    const root = await mkdtemp(join(tmpdir(), "omo-sync-shutdown-"))
    const paths = buildIdentityPaths(root, "agent")
    const server = new FakeSyncServer()
    const clock = new ManualClock()
    const timers: SyncRunnerTimers = {
      setTimeout: (run, ms) => {
        const cancel = clock.after(ms, run)
        const handle = setTimeout(() => undefined, 2_147_483_647)
        scheduled.set(handle, cancel)
        return handle
      },
      clearTimeout: (handle) => {
        if (handle === undefined) return
        scheduled.get(handle)?.()
        scheduled.delete(handle)
        clearTimeout(handle)
      },
    }
    const scheduled = new Map<ReturnType<typeof setTimeout>, () => void>()
    const publishing = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    let first: DeviceSync | undefined
    let release: Promise<void> | undefined
    let acquire: Promise<void> | undefined
    const diagnostics: unknown[] = []
    const recordDiagnostic = (_message: string, fields?: unknown) => {
      if (typeof fields === "object" && fields !== null && "code" in fields) diagnostics.push(fields.code)
    }
    const runner = createSyncRunner({
      loadRuntime: () => Promise.reject(new Error("Unexpected sidecar loading")),
      logger: {
        info: () => undefined,
        warn: recordDiagnostic,
        error: recordDiagnostic,
      },
      resolveSession: async () => ({
        transport: server.transport("device:fixture"),
        verifier: new FakeVerifier("acct"),
        sealer: new FakeSealer("acct"),
        space: FAKE_SPACE,
      }),
      open: async (options) => {
        const device = await openDeviceSync(options)
        if (device === null || first !== undefined) return device
        first = device
        return {
          ...device,
          async close(options) {
            try {
              await device.close(options)
            } finally {
              closed.resolve()
            }
          },
        }
      },
      watchHead: () => () => undefined,
      closeWaitMs: 20,
      timers,
    })
    try {
      await mkdir(paths.repo, { recursive: true })
      const repo = await gitRepo(paths.repo)
      await runner.acquire("agent", paths, { enabled: true })
      await runner.acquire("agent", paths, { enabled: true })
      await runner.release(paths.repo, { flushWithinMs: 10 })
      if (first === undefined) throw new Error("The original writer did not start")
      await first.engine.runCycle()
      expect(await runner.status(paths.repo)).not.toBeNull()
      await mkdir(join(paths.repo, "notes"))
      const key = "notes/committed-on-exit.md"
      await writeFile(join(paths.repo, key), "---\ndescription: local note\n---\nSaved before shutdown.\n")
      await repo.commit([key], "Save memory before shutdown")
      server.beforeNextAppend = async () => {
        publishing.resolve()
        await finish.promise
        if (outcome === "rejected") throw new Error("Fixture rejected the append")
      }

      release = runner.release(paths.repo, { flushWithinMs: 10 })
      await Promise.race([
        publishing.promise,
        release.then(() => {
          throw new Error("Shutdown returned without entering publication")
        }),
      ])
      clock.advance(10)
      await release
      acquire = runner.acquire("agent", paths, { enabled: true })
      clock.advance(20)
      await acquire
      expect(diagnostics.filter((code) => code !== undefined)).toEqual([
        SYNC_SHUTDOWN_FLUSH_EXCEEDED,
        SYNC_CLOSE_WAIT_EXCEEDED,
      ])
      expect(await runner.status(paths.repo)).toBeNull()

      finish.resolve()
      await closed.promise
      await runner.resumeIdle()
      expect(await runner.status(paths.repo)).not.toBeNull()
    } finally {
      finish.resolve()
      await Promise.allSettled([release, acquire])
      await runner.release(paths.repo)
      for (const handle of scheduled.keys()) timers.clearTimeout(handle)
      await rm(root, { recursive: true, force: true })
    }
  },
  GIT_TEST_TIMEOUT,
)
