import { expect, spyOn, test } from "bun:test"
import { mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import * as resilientFs from "../fs/resilient"
import { CANDIDATE_STALE_AGE_MS, sweepStaleLockCandidates } from "./candidate-sweep"
import { createLockRecord } from "./lock-record"
import * as ownership from "./lock-owner"
import { sweepDeadOwnerLocks } from "./dead-owner-sweep"
import { setLockCandidateFsForTests } from "./publish"
import { heldLinkPath, publishRecoveryLock, recoverStaleOwner, releaseRecoveryLock } from "./stale-owner"

test("#given a successor replaces a recovery owner after its nonce check #when release finishes #then the successor survives", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "recovery-successor-"))
  const target = path.join(directory, "task.lock.recovery")
  const previous = await createLockRecord("task")
  const next = await createLockRecord("task")
  const displace = async () => {
    await rename(target, `${target}.reaping-old`)
    expect(await publishRecoveryLock(target, next)).toBe(true)
  }
  const unlinkFile = resilientFs.unlink
  const remove = spyOn(resilientFs, "unlink").mockImplementation(async (file) => {
    if (file === target) await displace()
    return unlinkFile(file)
  })
  const move = spyOn(resilientFs, "rename").mockImplementation(async (from, to) => {
    if (from === target) await displace()
    await rename(from, to)
  })
  try {
    expect(await publishRecoveryLock(target, previous)).toBe(true)
    await releaseRecoveryLock(target, previous)
    expect((await ownership.readOwner(target))?.record?.nonce).toBe(next.nonce)
  } finally {
    move.mockRestore()
    remove.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

test("#given a hand-back before the tombstone scan #when the owner releases #then its restored path is removed", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "recovery-handback-scan-"))
  const target = path.join(directory, "task.lock.recovery")
  const moved = `${target}.reaping-owner`
  const read = ownership.readOwner
  const first = spyOn(ownership, "readOwner").mockImplementationOnce(async (file) => {
    const result = await read(file)
    await rename(moved, target)
    return result
  })
  try {
    const record = await createLockRecord("task")
    await writeFile(moved, JSON.stringify(record), { mode: 0o600 })
    await releaseRecoveryLock(target, record)
    expect(await readdir(directory)).toEqual([])
  } finally {
    first.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

// A reaper read dead recovery owner A, then a live successor B replaced it and finished while the
// reaper held B's record in a tombstone. The hand-back must not re-link B once B has released.

test("#given a live successor released while a reaper holds its record #when the reaper hands back #then the recovery lock stays free", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "recovery-reaper-handback-"))
  const lockPath = path.join(directory, "reflection-run.lock")
  const recoveryPath = `${lockPath}.recovery`
  const realRename = resilientFs.rename
  let successorReleased = false
  const rename = spyOn(resilientFs, "rename").mockImplementation(async (from, to) => {
    if (from !== recoveryPath) return realRename(from, to)
    const live = await createLockRecord("reflection-run")
    await writeFile(recoveryPath, JSON.stringify(live), { mode: 0o600 })
    await realRename(from, to)
    successorReleased = true
    await releaseRecoveryLock(recoveryPath, live)
  })
  try {
    const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore", windowsHide: true })
    expect(await child.exited).toBe(0)
    const dead = { ...(await createLockRecord("reflection-run")), pid: child.pid, process_start: "unavailable" }
    await writeFile(lockPath, JSON.stringify(dead), { mode: 0o600 })
    await writeFile(recoveryPath, JSON.stringify(dead), { mode: 0o600 })
    const snapshot = await ownership.readOwner(lockPath)
    if (snapshot === null) throw new Error("primary lock missing")

    await recoverStaleOwner(lockPath, snapshot, await createLockRecord("reflection-run"), Date.now(), 0)

    expect(successorReleased).toBe(true)
    expect(await stat(recoveryPath).catch(() => null)).toBeNull()
    expect((await readdir(directory)).filter((name) => name.includes(".reaping-"))).toEqual([])
  } finally {
    rename.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

test("#given a displaced live reaper after its final check #then no second reaper can publish a successor in its unlink window", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "recovery-unlink-"))
  const primary = path.join(directory, "task.lock")
  const recovery = `${primary}.recovery`
  const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore", windowsHide: true })
  await child.exited
  const owner = await createLockRecord("task")
  await writeFile(primary, JSON.stringify({ ...owner, pid: child.pid }))
  const snapshot = await ownership.readOwner(primary)
  if (!snapshot) throw new Error("missing primary")
  const original = resilientFs.unlink
  let displaced = false
  let secondWon = false
  const remove = spyOn(resilientFs, "unlink").mockImplementation(async (file) => {
    if (file === primary && !displaced) {
      displaced = true
      await rename(recovery, `${recovery}.reaping-delayed`)
      secondWon = await recoverStaleOwner(primary, snapshot, await createLockRecord("task"), Date.now(), 0)
      if (secondWon) await writeFile(primary, JSON.stringify(owner), { flag: "wx" })
    }
    return original(file)
  })
  try {
    await recoverStaleOwner(primary, snapshot, await createLockRecord("task"), Date.now(), 0)
    expect(displaced).toBe(true)
    expect(secondWon).toBe(false)
  } finally {
    remove.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

test("#given a contender paused before publication #then its candidate does not block the winning reaper", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "recovery-candidate-"))
  const primary = path.join(directory, "task.lock")
  const recovery = `${primary}.recovery`
  await writeFile(primary, "")
  const snapshot = await ownership.readOwner(primary)
  if (!snapshot) throw new Error("missing primary")
  const original = resilientFs.link
  let paused = false
  let reclaimed = false
  const publish = spyOn(resilientFs, "link").mockImplementation(async (source, target) => {
    if (target === recovery && !paused) {
      paused = true
      reclaimed = await recoverStaleOwner(
        primary,
        snapshot,
        await createLockRecord("task"),
        snapshot.mtimeMs + 101,
        100,
      )
    }
    return original(source, target)
  })
  const contender = await createLockRecord("task")
  try {
    expect(await publishRecoveryLock(recovery, contender)).toBe(true)
    expect(reclaimed).toBe(true)
    expect(await releaseRecoveryLock(recovery, contender)).toBe(true)
    expect(await readdir(directory)).toEqual([])
  } finally {
    publish.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

test("#given a delayed reaper moves a newly published claim #then hand-back works before promotion", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "recovery-promotion-"))
  const primary = path.join(directory, "task.lock")
  const recovery = `${primary}.recovery`
  await writeFile(primary, "")
  await writeFile(recovery, "")
  const snapshot = await ownership.readOwner(primary)
  if (!snapshot) throw new Error("missing primary")
  const now = Date.now() + 1_000
  const originalRename = resilientFs.rename
  const originalLink = resilientFs.link
  const judged = Promise.withResolvers<void>()
  const published = Promise.withResolvers<void>()
  const move = spyOn(resilientFs, "rename").mockImplementation(async (from, to) => {
    if (from === recovery) {
      judged.resolve()
      await published.promise
    }
    await originalRename(from, to)
  })
  try {
    const delayed = recoverStaleOwner(primary, snapshot, await createLockRecord("task"), now, 0)
    await judged.promise
    await rm(recovery)
    let paused = false
    const publish = spyOn(resilientFs, "link").mockImplementation(async (source, target) => {
      await originalLink(source, target)
      if (target === recovery && !paused) {
        paused = true
        await sweepStaleLockCandidates(directory, () => Date.now() + 2 * CANDIDATE_STALE_AGE_MS)
        published.resolve()
        await delayed
      }
    })
    try {
      expect(await recoverStaleOwner(primary, snapshot, await createLockRecord("task"), now, 0)).toBe(true)
      expect(await delayed).toBe(false)
      expect(await readdir(directory)).toEqual([])
    } finally {
      publish.mockRestore()
    }
  } finally {
    published.resolve()
    move.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

test.each(["EPERM", "EBUSY", "EACCES", "EIO"])(
  "#given private claim rename fails with %s #then only Windows sharing failures defer recovery",
  async (code) => {
    const directory = await mkdtemp(path.join(tmpdir(), "recovery-rename-"))
    const recovery = path.join(directory, "task.lock.recovery")
    const failure = Object.assign(new Error(code), { code })
    const move = spyOn(resilientFs, "rename").mockRejectedValue(failure)
    try {
      const published = publishRecoveryLock(recovery, await createLockRecord("task"))
      if (process.platform === "win32" && code !== "EIO") expect(await published).toBe(false)
      else await expect(published).rejects.toBe(failure)
      expect(await readdir(directory)).toEqual([])
    } finally {
      move.mockRestore()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test("#given hard links are unavailable #then a reaper cannot publish an unprotected recovery lock", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "recovery-no-link-"))
  const recovery = path.join(directory, "task.lock.recovery")
  const link = spyOn(resilientFs, "link").mockRejectedValue(
    Object.assign(new Error("unsupported"), { code: "ENOTSUP" }),
  )
  const restore = setLockCandidateFsForTests({
    writeFallback: async () => {
      throw new Error("interrupted fallback write")
    },
  })
  try {
    expect(await publishRecoveryLock(recovery, await createLockRecord("task"))).toBe(false)
    expect(await readdir(directory)).toEqual([])
  } finally {
    restore()
    link.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

test("#given two reapers holding dead snapshots #when a live successor's hand-backs straddle its release #then it is never restored", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "recovery-two-reapers-"))
  const lockPath = path.join(directory, "reflection-run.lock")
  const recoveryPath = `${lockPath}.recovery`
  const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore", windowsHide: true })
  expect(await child.exited).toBe(0)
  const dead = { ...(await createLockRecord("reflection-run")), pid: child.pid, process_start: "unavailable" }
  await writeFile(lockPath, JSON.stringify(dead), { mode: 0o600 })
  await writeFile(recoveryPath, JSON.stringify(dead), { mode: 0o600 })
  const primary = await ownership.readOwner(lockPath)
  const staleRecovery = await ownership.readOwner(recoveryPath)
  if (primary === null || staleRecovery === null) throw new Error("fixture missing")
  await rm(recoveryPath)
  const successor = await createLockRecord("reflection-run")
  expect(await publishRecoveryLock(recoveryPath, successor)).toBe(true)

  const gate = () => {
    let open: () => void = () => {}
    const opened = new Promise<void>((resolve) => (open = resolve))
    return { opened, open }
  }
  const moves = [gate(), gate()]
  const moved = [gate(), gate()]
  let reaper = 0
  let staleReads = 0
  let secondTombstone: string | undefined
  let secondTombstoneRead = false
  const realRename = resilientFs.rename
  const realReadOwner = ownership.readOwner
  const rename = spyOn(resilientFs, "rename").mockImplementation(async (from, to) => {
    await realRename(from, to)
    if (from !== recoveryPath) return
    const index = reaper++
    if (index === 0) {
      moved[0]?.open()
      await moves[0]?.opened
    } else secondTombstone = String(to)
  })
  const readOwner = spyOn(ownership, "readOwner").mockImplementation(async (file) => {
    if (file === recoveryPath && staleReads > 0) {
      staleReads -= 1
      return staleRecovery
    }
    const result = await realReadOwner(file)
    if (secondTombstone !== undefined && file === secondTombstone && !secondTombstoneRead) {
      secondTombstoneRead = true
      moved[1]?.open()
      await moves[1]?.opened
    }
    return result
  })
  const contender = await createLockRecord("reflection-run")
  const reap = (): Promise<boolean> => {
    staleReads = 2
    return recoverStaleOwner(lockPath, primary, contender, Date.now(), 0)
  }
  try {
    const first = reap()
    await moved[0]?.opened
    moves[0]?.open()
    expect(await first).toBe(false)
    expect((await realReadOwner(recoveryPath))?.record?.nonce).toBe(successor.nonce)

    const second = reap()
    await moved[1]?.opened
    expect(reaper).toBe(2)
    await releaseRecoveryLock(recoveryPath, successor)
    moves[1]?.open()
    expect(await second).toBe(false)

    expect(await stat(recoveryPath).catch(() => null)).toBeNull()
    expect((await readdir(directory)).filter((name) => name.includes(".reaping-") || name.includes(".held-"))).toEqual(
      [],
    )
  } finally {
    moves.forEach((entry) => entry.open())
    rename.mockRestore()
    readOwner.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

test("#given retained links of a dead and a live recovery holder #when the dead-owner sweep runs #then only the dead holder's link is removed", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "recovery-held-sweep-"))
  const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore", windowsHide: true })
  expect(await child.exited).toBe(0)
  try {
    const dead = { ...(await createLockRecord("task")), pid: child.pid, process_start: "unavailable" }
    const live = await createLockRecord("task")
    const recoveryPath = path.join(directory, "task.lock.recovery")
    await writeFile(heldLinkPath(recoveryPath, dead.nonce), JSON.stringify(dead))
    await writeFile(`${recoveryPath}.pending-${dead.nonce}`, JSON.stringify(dead))
    await writeFile(heldLinkPath(recoveryPath, live.nonce), JSON.stringify(live))

    await sweepDeadOwnerLocks(directory)

    expect(await readdir(directory)).toEqual([path.basename(heldLinkPath(recoveryPath, live.nonce))])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
