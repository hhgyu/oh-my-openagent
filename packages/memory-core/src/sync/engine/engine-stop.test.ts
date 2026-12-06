import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { GIT_TEST_TIMEOUT, makeDevice } from "./engine-harness.test-support"
import { FakeSyncServer } from "./fake-server.test-support"

test(
  "#given a local commit not yet seen by the watcher #when the engine stops with local flushing #then the peer reads it before any restart",
  async () => {
    const server = new FakeSyncServer()
    const writer = await makeDevice(server, "stop-writer")
    const peer = await makeDevice(server, "stop-peer")
    try {
      await writer.engine.runCycle()
      const key = "notes/last-commit.md"
      const text = "Written before the watcher saw the commit.\n"
      await writer.write(key, text)
      await writer.repo.commit([key], "Save the last local memory")

      await writer.engine.stop({ flushLocal: true })

      await peer.engine.runCycle()
      expect(await peer.read(key)).toBe(text)
    } finally {
      await peer.dispose()
      await writer.dispose()
    }
  },
  GIT_TEST_TIMEOUT,
)

test(
  "#given an earlier capture is already publishing #when a later commit is followed by flushing stop #then both commits reach the peer",
  async () => {
    const server = new FakeSyncServer()
    const writer = await makeDevice(server, "stop-active-writer")
    const peer = await makeDevice(server, "stop-active-peer")
    const publishing = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    let running: ReturnType<typeof writer.engine.runCycle> | undefined
    let stopping: Promise<void> | undefined
    try {
      const first = "notes/earlier-capture.md"
      const last = "notes/later-commit.md"
      await writer.write(first, "Already publishing.\n")
      server.beforeNextAppend = () => {
        publishing.resolve()
        return finish.promise
      }
      running = writer.engine.runCycle()
      await Promise.race([
        publishing.promise,
        running.then(() => {
          throw new Error("Earlier capture completed without entering the append gate")
        }),
      ])
      await writer.write(last, "Committed after the capture.\n")
      await writer.repo.commit([last], "Save memory during publication")
      writer.engine.notifyLocalCommit()

      stopping = writer.engine.stop({ flushLocal: true })
      finish.resolve()
      await stopping

      await peer.engine.runCycle()
      expect(await peer.read(first)).toBe("Already publishing.\n")
      expect(await peer.read(last)).toBe("Committed after the capture.\n")
    } finally {
      finish.resolve()
      await Promise.allSettled([running, stopping])
      await peer.dispose()
      await writer.dispose()
    }
  },
  GIT_TEST_TIMEOUT,
)

test.each(["seeded", "unborn"] as const)(
  "#given a %s branch with no pending writes #when the engine stops with local flushing #then it does not start another cycle",
  async (branch) => {
    const server = new FakeSyncServer()
    const device = await makeDevice(server, "stop-already-current")
    try {
      if (branch === "unborn") {
        execFileSync("git", ["update-ref", "-d", "HEAD"], { cwd: device.repo.root, timeout: GIT_TEST_TIMEOUT })
        expect(await device.repo.head()).toBeNull()
      }
      await device.engine.runCycle()
      const beforeStop = device.engine.cyclesRun
      await device.engine.stop({ flushLocal: true })
      expect(device.engine.cyclesRun).toBe(beforeStop)
    } finally {
      await device.dispose()
    }
  },
  GIT_TEST_TIMEOUT,
)
