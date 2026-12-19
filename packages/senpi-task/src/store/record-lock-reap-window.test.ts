import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import {
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import * as os from "node:os"
import { hostname, tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { readProcessStartIdentity } from "./lock-owner"
import { type RecordLockReapStage, setRecordLockReapHookForTests, withTaskRecordLock } from "./record-lock"

const dirs: string[] = []
const children: Bun.Subprocess[] = []
const restores: Array<() => void> = []
const childOptions = { stdout: "ignore", stderr: "ignore", windowsHide: true } as const

afterEach(async () => {
  for (const restore of restores.splice(0)) restore()
  for (const child of children.splice(0)) {
    child.kill()
    await child.exited
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function recordPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "record-lock-window-"))
  dirs.push(dir)
  return join(dir, "st_1.json")
}

function liveBody(token: string): string {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], childOptions)
  children.push(child)
  return `${child.pid}\n${Date.now()}\n${token}\n${readProcessStartIdentity(child.pid)}\n${hostname()}\n`
}

async function writeDeadLock(path: string): Promise<string> {
  const child = Bun.spawn([process.execPath, "-e", ""], childOptions)
  await child.exited
  const body = `${child.pid}\n0\ncrashed-holder\n`
  writeFileSync(`${path}.lock`, body)
  const longAgo = new Date(Date.now() - 60_000)
  utimesSync(`${path}.lock`, longAgo, longAgo)
  return body
}

function stepReaperOnce(stage: RecordLockReapStage, step: () => void): void {
  let stepped = false
  restores.push(
    setRecordLockReapHookForTests((reached) => {
      if (reached !== stage || stepped) return
      stepped = true
      step()
    }),
  )
}

function tombstone(path: string, reaper: string): string {
  const [pid, , , start, host] = reaper.split("\n")
  const digest = host ? createHash("sha256").update(host).digest("base64url") : ""
  const identity = Buffer.from(start || "unavailable").toString("base64url")
  return `${path}.lock.recovery.reaping-v2.${pid}.${digest}.${identity}.${crypto.randomUUID()}`
}

function lockTaken(path: string): unknown {
  try {
    return withTaskRecordLock(path, () => "ran")
  } catch (error) {
    return error
  }
}

describe("task record lock reap window", () => {
  test("#given a 63-byte hostname #when recovering a DAG owner lock #then the tombstone fits one component", async () => {
    const path = join(dirname(recordPath()), "a".repeat(64))
    await writeDeadLock(path)
    const host = spyOn(os, "hostname").mockReturnValue("h".repeat(63))
    restores.push(() => host.mockRestore())
    const rename = spyOn(fs, "renameSync")
    restores.push(() => rename.mockRestore())
    expect(lockTaken(path)).toBe("ran")
    const moved = rename.mock.calls.find(([from]) => from === `${path}.lock.recovery`)
    if (!moved) throw new Error("missing recovery rename")
    expect(Buffer.byteLength(basename(String(moved[1])))).toBeLessThanOrEqual(255)
  })

  test("#given tombstones during recovery #then recovery collects only the dead reaper's", async () => {
    const path = recordPath()
    const body = await writeDeadLock(path)
    const orphan = tombstone(path, `${body}unavailable\n${hostname()}\n`)
    const live = tombstone(path, liveBody("live-reaper"))
    writeFileSync(orphan, body)
    writeFileSync(live, liveBody("live-reaper"))

    expect(lockTaken(path)).toBe("ran")

    expect(() => statSync(orphan)).toThrow()
    expect(statSync(live).isFile()).toBe(true)
  })

  test("#given a hand-back finishing after retirement #then the still-live PID cannot block the next recovery", async () => {
    const path = recordPath()
    await writeDeadLock(path)
    const recovery = `${path}.lock.recovery`
    const moved = `${recovery}.reaping-delayed`
    stepReaperOnce("release_checked", () => linkSync(recovery, moved))
    expect(lockTaken(path)).toBe("ran")

    linkSync(moved, recovery)
    rmSync(moved)
    await writeDeadLock(path)
    expect(lockTaken(path)).toBe("ran")
  })

  test("#given a scanner removed the incomplete claim #when its writer resumes #then acquisition retries", async () => {
    const path = recordPath()
    await writeDeadLock(path)
    let removed = false
    restores.push(
      setRecordLockReapHookForTests((stage, claim) => {
        if (stage !== "claim_written" || removed) return
        removed = true
        rmSync(claim)
      }),
    )

    expect(lockTaken(path)).toBe("ran")
    expect(removed).toBe(true)
  })

  test("#given a recovery owner #when its public name becomes visible #then it shares the complete private claim", async () => {
    const path = recordPath()
    await writeDeadLock(path)
    const recovery = `${path}.lock.recovery`
    let links = 0
    stepReaperOnce("recovery_held", () => {
      const token = readFileSync(recovery, "utf8").split("\n")[2]
      const claim = statSync(`${recovery}.held-${token}`)
      if (claim.ino === statSync(recovery).ino) links = claim.nlink
    })

    expect(lockTaken(path)).toBe("ran")
    expect(links).toBe(2)
  })

  test("#given a retired recovery owner #when a delayed reaper moves its record #then it is not revived", async () => {
    const path = recordPath()
    const dead = await writeDeadLock(path)
    const recovery = `${path}.lock.recovery`
    writeFileSync(recovery, dead)
    const retired = liveBody(crypto.randomUUID())
    stepReaperOnce("recovery_judged", () => writeFileSync(recovery, retired))

    expect(lockTaken(path)).toBe("ran")
  })

  test("#given a new recovery owner after the release check #then release preserves the successor", async () => {
    const path = recordPath()
    await writeDeadLock(path)
    const recovery = `${path}.lock.recovery`
    const token = crypto.randomUUID()
    const successor = liveBody(token)
    stepReaperOnce("release_checked", () => {
      renameSync(recovery, `${recovery}.reaping-delayed`)
      writeFileSync(`${recovery}.held-${token}`, successor)
      writeFileSync(recovery, successor)
    })

    expect(lockTaken(path)).toBe("ran")
    expect(readFileSync(recovery, "utf8")).toBe(successor)
  })

  test("#given tombstones of a dead and a live reaper #when the next acquisition is uncontended #then only the dead reaper's is collected whatever owner it moved", async () => {
    const path = recordPath()
    const deadReaper = Bun.spawn([process.execPath, "-e", ""], childOptions)
    await deadReaper.exited
    const dead = `${deadReaper.pid}\n0\n${crypto.randomUUID()}\nunavailable\n`
    const orphan = tombstone(path, `${dead}${hostname()}\n`)
    const inFlight = tombstone(path, liveBody(crypto.randomUUID()))
    const foreign = tombstone(path, `${dead}remote-${hostname()}\n`)
    const legacy = `${path}.lock.recovery.reaping-${deadReaper.pid}-${crypto.randomUUID()}`
    const anonymous = `${path}.lock.recovery.reaping-${crypto.randomUUID()}`
    const actual = readProcessStartIdentity(process.pid)
    expect(actual).not.toBeNull()
    const previous = `${actual?.split(":")[0]}:1`
    const recycled = tombstone(path, `${process.pid}\n0\n${crypto.randomUUID()}\n${previous}\n${hostname()}\n`)
    const moved = `${deadReaper.pid}\n0\nmoved-dead-owner\n`
    const hostless = tombstone(path, moved)
    for (const file of [foreign, legacy, anonymous, hostless]) writeFileSync(file, moved)
    const live = liveBody("moved-live-owner")
    writeFileSync(recycled, live)
    writeFileSync(orphan, live)
    writeFileSync(inFlight, moved)

    expect(lockTaken(path)).toBe("ran")

    const cases = { foreign, legacy, anonymous, hostless, recycled }
    const retained = Object.entries(cases)
      .filter(([, file]) => fs.existsSync(file))
      .map(([name]) => name)
    expect(retained).toEqual(["foreign", "legacy", "anonymous", "hostless"])
    expect(() => statSync(orphan)).toThrow()
    expect(statSync(inFlight).isFile()).toBe(true)
  })

  test.skipIf(process.platform !== "win32")(
    "#given the private claim stays shared through every retirement attempt #when the reaper releases #then the retirement is retried and later reapers proceed",
    async () => {
      const path = recordPath()
      await writeDeadLock(path)
      let refusals = 0
      let sharing = true
      const realRm = fs.rmSync
      const spy = spyOn(fs, "rmSync").mockImplementation(((target: fs.PathLike, options?: fs.RmOptions) => {
        if (String(target).includes(".recovery.held-") && sharing) {
          refusals += 1
          throw Object.assign(new Error("EACCES: sharing violation"), { code: "EACCES" })
        }
        return realRm(target, options)
      }) as typeof fs.rmSync)
      restores.push(() => spy.mockRestore())

      expect(lockTaken(path)).toBe("ran")

      expect(refusals).toBeGreaterThanOrEqual(3)
      sharing = false
      let denied = 0
      const read = fs.readFileSync
      const readSpy = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof read>) => {
        if (String(args[0]).includes(".recovery.retired-")) {
          denied++
          throw Object.assign(new Error("sharing violation"), { code: "EACCES" })
        }
        return read(...args)
      }) as typeof read)
      try {
        expect(lockTaken(path)).toBe("ran")
        expect(denied).toBeGreaterThan(0)
      } finally {
        readSpy.mockRestore()
      }
      await writeDeadLock(path)
      expect(lockTaken(path)).toBe("ran")
      expect(readdirSync(dirname(path)).filter((name) => name.includes(".recovery"))).toEqual([])
    },
  )

  test("#given a displaced live reaper #when a contender finds the recovery name free #then the primary is still protected", async () => {
    const path = recordPath()
    const dead = await writeDeadLock(path)
    const token = crypto.randomUUID()
    const retained = `${path}.lock.recovery.held-${token}`
    writeFileSync(retained, liveBody(token))

    const result = lockTaken(path)

    expect(result).toBeInstanceOf(Error)
    expect(readFileSync(`${path}.lock`, "utf8")).toBe(dead)
    rmSync(retained)
    expect(lockTaken(path)).toBe("ran")
  })

  test("#given a reaper holding the recovery lock #when a live holder publishes before the reaper re-reads #then the live lock is never removed", async () => {
    // given - the dead lock is judged, then replaced by a live holder's lock inside the window
    const path = recordPath()
    await writeDeadLock(path)
    const live = liveBody("fresh-holder")
    stepReaperOnce("recovery_held", () => {
      rmSync(`${path}.lock`)
      writeFileSync(`${path}.lock`, live)
    })

    // when
    const result = lockTaken(path)

    // then
    expect(result).toBeInstanceOf(Error)
    expect(readFileSync(`${path}.lock`, "utf8")).toBe(live)
  })

  test("#given a reaper that re-read the dead lock unchanged #when another reaper owns the recovery lock by then #then the reaper does not unlink the primary", async () => {
    // given - the recovery lock is taken over by a live reaper between the re-read and the unlink
    const path = recordPath()
    const dead = await writeDeadLock(path)
    const otherReaper = liveBody("other-reaper")
    stepReaperOnce("judged_unchanged", () => writeFileSync(`${path}.lock.recovery`, otherReaper))

    // when
    const result = lockTaken(path)

    // then
    expect(result).toBeInstanceOf(Error)
    expect(readFileSync(`${path}.lock`, "utf8")).toBe(dead)
    expect(readFileSync(`${path}.lock.recovery`, "utf8")).toBe(otherReaper)
  })
})
