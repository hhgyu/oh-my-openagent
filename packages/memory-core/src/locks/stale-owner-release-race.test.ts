import { expect, spyOn, test } from "bun:test"
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import * as resilientFs from "../fs/resilient"
import { acquireWithoutDirectorySweep } from "./acquire-core"
import { createLockRecord, parseLockRecord } from "./lock-record"
import { provenDeadTakeoverFor } from "./proven-dead-takeovers"
import { setLockCandidateFsForTests } from "./publish"

// A counting lease retained for a child records the child's pid, so once the child exits the slot
// record is provably dead while its supervisor is still alive and about to release it. A waiter that
// proves the record dead races that release for the same unlink (#12089).

test.each(["EPERM", "EBUSY"])(
  "#given an exited child's slot #when release races reclaim with %s #then retry acquires without takeover proof",
  async (code) => {
    const directory = await mkdtemp(path.join(tmpdir(), "stale-owner-release-race-"))
    const lockPath = path.join(directory, "reflection-run.slot-1.lock")
    const restore = setLockCandidateFsForTests({
      isSharingError: (error) => error instanceof Error && "code" in error && error.code === code,
    })
    const realUnlink = resilientFs.unlink
    let raced = false
    const reclaim = spyOn(resilientFs, "unlink").mockImplementation(async (target) => {
      if (raced || target !== lockPath) return realUnlink(target)
      raced = true
      await unlink(lockPath)
      throw Object.assign(new Error("sharing violation"), { code })
    })
    try {
      const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" })
      expect(await child.exited).toBe(0)
      const owner = { ...(await createLockRecord("reflection-run")), pid: child.pid, process_start: "unavailable" }
      await writeFile(lockPath, JSON.stringify(owner), { mode: 0o600 })
      const waiter = await createLockRecord("reflection-run")

      await acquireWithoutDirectorySweep(lockPath, waiter, { waitTimeoutMs: 5_000, retryDelayMs: 1 })

      expect(raced).toBe(true)
      expect(parseLockRecord(await readFile(lockPath, "utf8"))?.nonce).toBe(waiter.nonce)
      expect(provenDeadTakeoverFor(lockPath, waiter.nonce)).toBeUndefined()
    } finally {
      reclaim.mockRestore()
      restore()
      await rm(directory, { recursive: true, force: true })
    }
  },
)
