import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DEFAULT_WRITE_FILE_SYSTEM } from "../writer"
import { acquireMigrationLock, migrationLockPath } from "./lock"
import {
  createMigrationFileSystem,
  DEFAULT_MIGRATION_FILE_SYSTEM,
  type MigrationClock,
  type MigrationFileSystem,
} from "./types"

function virtualClock(start: number): MigrationClock {
  let now = start
  return {
    now: () => now,
    sleep: (milliseconds) => {
      now += milliseconds
    },
  }
}

describe("migration lock release race (#17502)", () => {
  const directories: string[] = []

  afterEach(() => {
    while (directories.length > 0) {
      const directory = directories.pop()
      if (directory !== undefined) rmSync(directory, { force: true, recursive: true })
    }
  })

  test("#given a real filesystem and a busy mutation guard #when the old holder releases before takeover #then the successor lock survives", () => {
    const home = mkdtempSync(join(tmpdir(), "omo-migration-lock-17502-"))
    directories.push(home)
    const env = { HOME: home }
    const lockPath = migrationLockPath(env)
    const guardPath = lockPath + ".guard"
    const holderA = acquireMigrationLock({
      clock: virtualClock(0),
      env,
      fileSystem: DEFAULT_MIGRATION_FILE_SYSTEM,
      process: { isAlive: () => true, pid: 1001 },
    })
    if (holderA === null) throw new Error("Expected holder A to acquire")
    writeFileSync(guardPath, JSON.stringify({ leaseExpiresAt: 1_000, nonce: "guard-b", pid: 2002 }) + "\n", "utf-8")

    holderA.release()
    rmSync(guardPath)

    const holderB = acquireMigrationLock({
      clock: virtualClock(90_001),
      env,
      fileSystem: DEFAULT_MIGRATION_FILE_SYSTEM,
      process: { isAlive: () => true, pid: 2002 },
    })
    const holderC = acquireMigrationLock({
      clock: virtualClock(90_002),
      env,
      fileSystem: DEFAULT_MIGRATION_FILE_SYSTEM,
      process: { isAlive: () => true, pid: 3003 },
    })

    expect(holderB).not.toBeNull()
    expect(holderC).toBeNull()
    expect(existsSync(lockPath)).toBe(true)
    expect(readFileSync(lockPath, "utf-8")).toContain('"pid":2002')
    expect(readFileSync(lockPath, "utf-8")).toContain('"nonce":')
    holderB?.release()
    expect(existsSync(lockPath)).toBe(false)
  })

  test("#given removeIfContentsMatchSync quarantines a mismatched lock #when a contender publishes a fresh lock right before restore #then the contender lock survives without being overwritten", () => {
    const home = mkdtempSync(join(tmpdir(), "omo-migration-lock-17502-remove-restore-"))
    directories.push(home)
    const lockPath = migrationLockPath({ HOME: home })
    mkdirSync(dirname(lockPath), { recursive: true })
    const initialContent = JSON.stringify({ leaseExpiresAt: 1000, nonce: "holder-b", pid: 2002 }) + "\n"
    const contenderContent = JSON.stringify({ leaseExpiresAt: 2000, nonce: "contender-c", pid: 3003 }) + "\n"
    writeFileSync(lockPath, initialContent, "utf-8")

    let hookFired = false
    const fileSystem = createMigrationFileSystem({
      beforeRestore: (targetPath, operation) => {
        if (targetPath === lockPath && operation === "remove-mismatch") {
          hookFired = true
          writeFileSync(targetPath, contenderContent, { encoding: "utf-8", flag: "wx" })
        }
      },
    })

    const removed = fileSystem.removeIfContentsMatchSync(
      lockPath,
      JSON.stringify({ leaseExpiresAt: 500, nonce: "stale-holder-a", pid: 1001 }) + "\n",
    )

    expect(hookFired).toBe(true)
    expect(removed).toBe(false)
    expect(readFileSync(lockPath, "utf-8")).toBe(contenderContent)
  })

  test("#given replaceIfContentsMatchSync quarantines a mismatched lock #when a contender publishes a fresh lock right before restore #then the contender lock survives without being overwritten", () => {
    const home = mkdtempSync(join(tmpdir(), "omo-migration-lock-17502-replace-mismatch-"))
    directories.push(home)
    const lockPath = migrationLockPath({ HOME: home })
    mkdirSync(dirname(lockPath), { recursive: true })
    const initialContent = JSON.stringify({ leaseExpiresAt: 1000, nonce: "holder-b", pid: 2002 }) + "\n"
    const contenderContent = JSON.stringify({ leaseExpiresAt: 2000, nonce: "contender-c", pid: 3003 }) + "\n"
    writeFileSync(lockPath, initialContent, "utf-8")

    let hookFired = false
    const fileSystem = createMigrationFileSystem({
      beforeRestore: (targetPath, operation) => {
        if (targetPath === lockPath && operation === "replace-mismatch") {
          hookFired = true
          writeFileSync(targetPath, contenderContent, { encoding: "utf-8", flag: "wx" })
        }
      },
    })

    const replaced = fileSystem.replaceIfContentsMatchSync(
      lockPath,
      JSON.stringify({ leaseExpiresAt: 500, nonce: "stale-holder-a", pid: 1001 }) + "\n",
      JSON.stringify({ leaseExpiresAt: 3000, nonce: "stale-holder-a", pid: 1001 }) + "\n",
    )

    expect(hookFired).toBe(true)
    expect(replaced).toBe(false)
    expect(readFileSync(lockPath, "utf-8")).toBe(contenderContent)
  })

  test("#given holder A renews its lock #when a contender publishes a fresh lock right before replace publish #then the contender lock survives and renew throws ownership lost", () => {
    const home = mkdtempSync(join(tmpdir(), "omo-migration-lock-17502-renew-eexist-"))
    directories.push(home)
    const env = { HOME: home }
    const lockPath = migrationLockPath(env)
    const contenderContent = JSON.stringify({ leaseExpiresAt: 60_000, nonce: "contender-b", pid: 2002 }) + "\n"

    let hookFired = false
    const fileSystem = createMigrationFileSystem({
      beforeRestore: (targetPath, operation) => {
        if (targetPath === lockPath && operation === "replace-publish") {
          hookFired = true
          writeFileSync(targetPath, contenderContent, { encoding: "utf-8", flag: "wx" })
        }
      },
    })

    const holderA = acquireMigrationLock({
      clock: virtualClock(0),
      env,
      fileSystem,
      process: { isAlive: () => true, pid: 1001 },
    })
    if (holderA === null) throw new Error("Expected holder A to acquire")

    expect(() => holderA.renew()).toThrow("Migration lock ownership was lost")
    expect(hookFired).toBe(true)
    expect(readFileSync(lockPath, "utf-8")).toBe(contenderContent)
  })

  function setup(name: string) {
    const home = mkdtempSync(join(tmpdir(), `omo-migration-lock-17502-${name}-`))
    directories.push(home)
    const env = { HOME: home }
    const acquire = (pid: number, now: number, fileSystem: MigrationFileSystem = DEFAULT_MIGRATION_FILE_SYSTEM) =>
      acquireMigrationLock({ clock: virtualClock(now), env, fileSystem, process: { isAlive: () => true, pid } })
    return { acquire, lockPath: migrationLockPath(env) }
  }

  function required<T>(value: T | null): T {
    if (value === null) throw new Error("Expected to acquire the migration lock")
    return value
  }

  for (const operation of ["release", "renew"] as const) {
    test(`#given a stale holder that displaced its successor #when the guard expires during ${operation} #then a third process cannot acquire`, () => {
      const { acquire, lockPath } = setup(`displaced-${operation}`)
      let contender: ReturnType<typeof acquire> | undefined
      const stale = required(
        acquire(
          1,
          0,
          createMigrationFileSystem({
            beforeRestore: (path) => {
              if (path === lockPath) contender = acquire(3, 94_000)
            },
          }),
        ),
      )
      required(acquire(2, 90_001))

      if (operation === "renew") expect(() => stale.renew()).toThrow("ownership was lost")
      else stale.release()

      expect(contender).toBeNull()
      expect(readFileSync(lockPath, "utf-8")).toContain('"pid":2')
    })

    test(`#given a displaced successor #when ${operation} cannot restore it #then its lease still protects the lock`, () => {
      const { acquire } = setup(`denied-${operation}`)
      const stale = required(
        acquire(
          1,
          0,
          createMigrationFileSystem({
            linkSync: (from, to) => {
              if (/\.(removing|replacing)-/.test(String(from))) throw new Error("restore denied")
              linkSync(from, to)
            },
          }),
        ),
      )
      required(acquire(2, 90_001))

      expect(() => stale[operation]()).toThrow("restore denied")

      expect(acquire(3, 94_000)).toBeNull()
    })
  }

  test("#given a contender that already looked for displaced leases #when its guard is reclaimed and the new lock displaced #then it cannot publish", () => {
    const { acquire, lockPath } = setup("scan")
    let successor: ReturnType<typeof acquire> | undefined
    const contender = acquire(2, 0, {
      ...DEFAULT_MIGRATION_FILE_SYSTEM,
      readdirSync: (path) => {
        const names = DEFAULT_MIGRATION_FILE_SYSTEM.readdirSync(path)
        if (successor === undefined) {
          successor = acquire(3, 10_000)
          renameSync(lockPath, `${lockPath}.removing-${randomUUID()}`)
        }
        return names
      },
    })

    expect(successor).not.toBeNull()
    expect(contender).toBeNull()
    expect(existsSync(lockPath)).toBe(false)
  })

  test("#given a contender about to publish #when its guard is reclaimed and the new lock displaced #then the late publication fails", () => {
    const { acquire, lockPath } = setup("publish")
    let successor: ReturnType<typeof acquire> | undefined
    const contender = acquire(2, 0, {
      ...DEFAULT_MIGRATION_FILE_SYSTEM,
      linkSync: (from, to) => {
        if (successor === undefined) {
          successor = acquire(3, 10_000)
          renameSync(lockPath, `${lockPath}.removing-${randomUUID()}`)
        }
        DEFAULT_MIGRATION_FILE_SYSTEM.linkSync(from, to)
      },
    })

    expect(successor).not.toBeNull()
    expect(contender).toBeNull()
    expect(existsSync(lockPath)).toBe(false)
  })

  for (const code of ["EPERM", "ENOTSUP", "EACCES"]) {
    test(`#given a file system that refuses hard links with ${code} #when a process migrates #then the lock is still exclusive, renewable and released`, () => {
      const { acquire, lockPath } = setup(`no-links-${code}`)
      const fileSystem = createMigrationFileSystem({
        linkSync: () => {
          throw Object.assign(new Error("operation not supported"), { code })
        },
      })

      const holder = required(acquire(1, 0, fileSystem))
      expect(acquire(2, 0, fileSystem)).toBeNull()
      holder.renew()
      expect(readFileSync(lockPath, "utf-8")).toContain('"pid":1')
      holder.release()

      expect(existsSync(lockPath)).toBe(false)
      expect(acquire(2, 0, fileSystem)).not.toBeNull()
    })
  }

  test("#given no hard links and a stalled record write #when another process replaced the empty lock #then the stalled one does not get it", () => {
    const { acquire, lockPath } = setup("no-links-stalled")
    const fileSystem = createMigrationFileSystem({
      linkSync: () => {
        throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" })
      },
    })
    const write = DEFAULT_WRITE_FILE_SYSTEM.writeFileExclusiveSync
    let successor: ReturnType<typeof acquire> | undefined
    const stalled = spyOn(DEFAULT_WRITE_FILE_SYSTEM, "writeFileExclusiveSync").mockImplementation((path, content) => {
      if (path !== lockPath || successor !== undefined) return write(path, content)
      // The file exists but its record is not written yet; the write then goes to a file that lost its name.
      write(path, "")
      successor = null
      successor = acquire(3, 10_000)
    })

    try {
      expect(acquire(2, 0, fileSystem)).toBeNull()
    } finally {
      stalled.mockRestore()
    }

    expect(successor).not.toBeNull()
    expect(readFileSync(lockPath, "utf-8")).toContain('"pid":3')
  })

  test("#given no hard links and a contender about to create the lock #when its guard is reclaimed and the new lock displaced #then it does not get the lock", () => {
    const { acquire, lockPath } = setup("no-links-displaced")
    const fileSystem = createMigrationFileSystem({
      linkSync: () => {
        throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" })
      },
    })
    const write = DEFAULT_WRITE_FILE_SYSTEM.writeFileExclusiveSync
    let successor: ReturnType<typeof acquire> | undefined
    const stalled = spyOn(DEFAULT_WRITE_FILE_SYSTEM, "writeFileExclusiveSync").mockImplementation((path, content) => {
      if (path === lockPath && successor === undefined) {
        successor = null
        successor = acquire(3, 10_000)
        renameSync(lockPath, `${lockPath}.removing-${randomUUID()}`)
      }
      write(path, content)
    })

    try {
      expect(acquire(2, 0, fileSystem)).toBeNull()
    } finally {
      stalled.mockRestore()
    }

    expect(successor).not.toBeNull()
    expect(existsSync(lockPath)).toBe(false)
  })

  test("#given a displaced successor whose path a revoked contender took for a moment #when the stale release restores it #then its lease still protects the lock", () => {
    const { acquire, lockPath } = setup("restore-occupied")
    const intruder = `${JSON.stringify({ leaseExpiresAt: 200_000, nonce: "revoked", pid: 4 })}\n`
    const stale = required(
      acquire(
        1,
        0,
        createMigrationFileSystem({
          beforeRestore: (path) => {
            if (path === lockPath) writeFileSync(lockPath, intruder, { flag: "wx" })
          },
        }),
      ),
    )
    const successor = required(acquire(2, 90_001))

    stale.release()
    rmSync(lockPath)

    expect(acquire(3, 94_000)).toBeNull()
    successor.release()
    expect(acquire(3, 94_000)).not.toBeNull()
  })

  test("#given a renewal whose old lease file is busy #when the holder releases #then the next process gets the lock", () => {
    const { acquire } = setup("renew-busy")
    const holder = required(acquire(1, 0))
    const unlink = DEFAULT_WRITE_FILE_SYSTEM.unlinkSync
    const busy = spyOn(DEFAULT_WRITE_FILE_SYSTEM, "unlinkSync").mockImplementation((path) => {
      if (path.includes(".replacing-")) throw Object.assign(new Error("file busy"), { code: "EBUSY" })
      unlink(path)
    })

    try {
      holder.renew()
    } finally {
      busy.mockRestore()
    }
    holder.release()

    expect(acquire(2, 1_000)).not.toBeNull()
  })

  test("#given a renewal that stalls between its file operations #when its guard expires before its lease #then nobody else can acquire", () => {
    const { acquire } = setup("renew-gap")
    const holder = required(acquire(1, 0))
    const unlink = DEFAULT_WRITE_FILE_SYSTEM.unlinkSync
    const contenders: ReturnType<typeof acquire>[] = []
    let isProbing = false
    const stalled = spyOn(DEFAULT_WRITE_FILE_SYSTEM, "unlinkSync").mockImplementation((path) => {
      unlink(path)
      if (isProbing) return
      isProbing = true
      contenders.push(acquire(2, 10_000))
      isProbing = false
    })

    try {
      holder.renew()
    } finally {
      stalled.mockRestore()
    }

    expect(contenders.length).toBeGreaterThan(0)
    expect(contenders.every((contender) => contender === null)).toBe(true)
  })

  test("#given a published lock whose guard cannot be removed #when acquiring ends #then the caller gets the lock", () => {
    const { acquire, lockPath } = setup("guard-denied")

    const holder = acquire(1, 0, {
      ...DEFAULT_MIGRATION_FILE_SYSTEM,
      removeIfContentsMatchSync: (path, expected) => {
        if (path.endsWith(".guard")) throw Object.assign(new Error("guard busy"), { code: "EBUSY" })
        return DEFAULT_MIGRATION_FILE_SYSTEM.removeIfContentsMatchSync(path, expected)
      },
    })

    expect(holder).not.toBeNull()
    expect(existsSync(lockPath)).toBe(true)
  })

  test("#given no hard links #when the new lock cannot be read back #then the caller still gets it", () => {
    const { acquire, lockPath } = setup("no-links-unreadable")
    const fileSystem = createMigrationFileSystem({
      linkSync: () => {
        throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" })
      },
    })
    const read = DEFAULT_WRITE_FILE_SYSTEM.readFileSync
    const denied = spyOn(DEFAULT_WRITE_FILE_SYSTEM, "readFileSync").mockImplementation((path, encoding) => {
      if (path === lockPath) throw Object.assign(new Error("read failed"), { code: "EIO" })
      return read(path, encoding)
    })

    try {
      expect(acquire(1, 0, fileSystem)).not.toBeNull()
    } finally {
      denied.mockRestore()
    }
  })

  for (const operation of ["release", "renew"] as const) {
    test(`#given a stalled ${operation} that moved an expired successor aside #when a third process takes over and finishes #then the old lock does not come back`, () => {
      const { acquire, lockPath } = setup(`resurrect-${operation}`)
      const stale = required(
        acquire(
          1,
          0,
          createMigrationFileSystem({
            beforeRestore: (path) => {
              if (path === lockPath) required(acquire(3, 200_000)).release()
            },
          }),
        ),
      )
      required(acquire(2, 90_001))

      if (operation === "renew") expect(() => stale.renew()).toThrow("ownership was lost")
      else stale.release()

      expect(readdirSync(dirname(lockPath)).filter((name) => name.startsWith(".migration.lock"))).toEqual([])
    })
  }

  test("#given a stalled renewal #when another process takes over and finishes meanwhile #then the renewal reports the lost ownership", () => {
    const { acquire, lockPath } = setup("renew-consumed")
    const holder = required(
      acquire(
        1,
        0,
        createMigrationFileSystem({
          beforeRestore: (path, operation) => {
            if (path === lockPath && operation === "replace-publish") required(acquire(3, 200_000)).release()
          },
        }),
      ),
    )

    expect(() => holder.renew()).toThrow("ownership was lost")

    expect(existsSync(lockPath)).toBe(false)
  })

  test("#given a staged lock that cannot be removed #when the lock was published #then the caller gets it and the guard is released", () => {
    const { acquire, lockPath } = setup("guard-cleanup")
    const guardPath = `${lockPath}.guard`

    const holder = acquire(1, 0, {
      ...DEFAULT_MIGRATION_FILE_SYSTEM,
      unlinkSync: (path) => {
        if (path.startsWith(`${guardPath}.`)) throw Object.assign(new Error("cleanup denied"), { code: "EIO" })
        DEFAULT_MIGRATION_FILE_SYSTEM.unlinkSync(path)
      },
    })

    expect(existsSync(guardPath)).toBe(false)
    required(holder).release()
    expect(existsSync(lockPath)).toBe(false)
  })

  test("#given a renewed lock whose staged copy cannot be removed #when the holder releases #then the lock is gone", () => {
    const { acquire, lockPath } = setup("renew-cleanup")
    const holder = required(acquire(1, 0))
    const unlink = DEFAULT_WRITE_FILE_SYSTEM.unlinkSync
    const denied = spyOn(DEFAULT_WRITE_FILE_SYSTEM, "unlinkSync").mockImplementation((path) => {
      if (path.includes(".renewing-")) throw Object.assign(new Error("cleanup denied"), { code: "EACCES" })
      unlink(path)
    })

    try {
      holder.renew()
      expect(denied.mock.calls.some(([path]) => path.includes(".renewing-"))).toBe(true)
    } finally {
      denied.mockRestore()
    }
    holder.release()

    expect(existsSync(lockPath)).toBe(false)
  })
})
