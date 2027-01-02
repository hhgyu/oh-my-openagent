import { afterEach, describe, expect, spyOn, test } from "bun:test"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as resilient from "../fs/resilient"
import { withLocalJournalLock } from "./lock"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function freshDir(): { dir: string; lockPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "omo-journal-lock-recovery-"))
  dirs.push(dir)
  return { dir, lockPath: join(dir, "state.lock") }
}

async function waitForFile(file: string, child: ReturnType<typeof Bun.spawn>): Promise<void> {
  while (!existsSync(file)) {
    if (child.exitCode !== null) throw new Error(`child exited before writing ${file}`)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function lockChildSource(): string {
  const lockUrl = new URL("./lock.ts", import.meta.url).href
  return `
import { existsSync, writeFileSync } from "node:fs";
const { withLocalJournalLock } = await import(${JSON.stringify(lockUrl)});
const [lockPath, readyPath, releasePath] = process.argv.slice(1);
await withLocalJournalLock(lockPath, async () => {
  writeFileSync(readyPath, String(process.pid));
  while (!existsSync(releasePath)) await new Promise((resolve) => setImmediate(resolve));
});
`
}

/** The pid of a process that has exited. */
async function deadPid(): Promise<number> {
  const child = Bun.spawn({ cmd: [process.execPath, "-e", ""], stdout: "ignore", stderr: "ignore" })
  await child.exited
  return child.pid
}

/**
 * A second process that wants the lock. Every look at its clock is a second later than the one before, so its wait ends
 * after a few tries. It exits 3 from inside the lock, and otherwise prints why it gave up.
 */
function rivalSource(): string {
  const lockUrl = new URL("./lock.ts", import.meta.url).href
  return `
const { withLocalJournalLock } = await import(${JSON.stringify(lockUrl)});
const realNow = Date.now;
let passed = 0;
Date.now = () => realNow() + (passed += 1000);
try {
  await withLocalJournalLock(process.argv[1], async () => process.exit(3));
} catch (error) {
  console.log(error.name);
}
`
}

describe("withLocalJournalLock recovery", () => {
  test("#given a stale lock one process is about to remove #when a second process reclaims it in that moment #then the second one does not get the lock", async () => {
    const { lockPath } = freshDir()
    writeFileSync(lockPath, `${await deadPid()}\n\n`, { encoding: "utf8", mode: 0o600 })
    const realUnlink = resilient.unlinkSync
    let rival: string | undefined
    const unlink = spyOn(resilient, "unlinkSync").mockImplementation((path) => {
      if (rival === undefined && path === lockPath) {
        const run = Bun.spawnSync({ cmd: [process.execPath, "-e", rivalSource(), lockPath], stdout: "pipe" })
        rival = run.exitCode === 3 ? "entered" : run.stdout.toString().trim()
      }
      realUnlink(path)
    })
    try {
      expect(await withLocalJournalLock(lockPath, async () => "entered")).toBe("entered")
    } finally {
      unlink.mockRestore()
    }
    expect(rival).toBe("JournalLockTimeoutError")
  })

  test("#given a process that died while reclaiming a stale lock #when another acquires #then it is not blocked", async () => {
    const { lockPath } = freshDir()
    const dead = await deadPid()
    writeFileSync(lockPath, `${dead}\n\n`, { encoding: "utf8", mode: 0o600 })
    writeFileSync(`${lockPath}.reclaim`, `${dead}\n\n`, { encoding: "utf8", mode: 0o600 })
    expect(await withLocalJournalLock(lockPath, async () => "acquired")).toBe("acquired")
    expect(existsSync(lockPath)).toBe(false)
  })

  test("#given a reclaim claim being written #when another process looks at it #then it is left to its writer", async () => {
    const { dir, lockPath } = freshDir()
    writeFileSync(lockPath, `${await deadPid()}\n\n`, { encoding: "utf8", mode: 0o600 })
    const realWrite = resilient.writeSync
    let rival: string | undefined
    const write = spyOn(resilient, "writeSync").mockImplementation(((...args: Parameters<typeof realWrite>) => {
      if (rival === undefined && existsSync(`${lockPath}.reclaim`)) {
        const run = Bun.spawnSync({ cmd: [process.execPath, "-e", rivalSource(), lockPath], stdout: "pipe" })
        rival = run.exitCode === 3 ? "entered" : run.stdout.toString().trim()
      }
      return realWrite(...args)
    }) as typeof realWrite)
    try {
      expect(await withLocalJournalLock(lockPath, async () => "entered")).toBe("entered")
    } finally {
      write.mockRestore()
    }
    expect(rival).toBe("JournalLockTimeoutError")
    expect(readdirSync(dir)).toEqual([])
  })

  test.each([
    ["names a running process whose start time cannot be read", `${process.pid}\n\n`],
    ["is empty", ""],
  ])(
    "#given a reclaim claim over a minute old that %s #when another acquires #then it is not blocked",
    async (_, claim) => {
      const { dir, lockPath } = freshDir()
      writeFileSync(lockPath, `${await deadPid()}\n\n`, { encoding: "utf8", mode: 0o600 })
      writeFileSync(`${lockPath}.reclaim`, claim, { encoding: "utf8", mode: 0o600 })
      const old = new Date(Date.now() - 61_000)
      utimesSync(`${lockPath}.reclaim`, old, old)
      expect(await withLocalJournalLock(lockPath, async () => "acquired")).toBe("acquired")
      expect(readdirSync(dir)).toEqual([])
    },
  )

  test("#given a lock file replaced while its holder is inside #when the holder releases #then the replacement stays", async () => {
    const { lockPath } = freshDir()
    const ready = join(lockPath, "..", "ready")
    const release = join(lockPath, "..", "release")
    const child = Bun.spawn({
      cmd: [process.execPath, "-e", lockChildSource(), lockPath, ready, release],
      stdout: "ignore",
      stderr: "pipe",
    })
    try {
      await waitForFile(ready, child)
      const original = readFileSync(lockPath, "utf8")
      expect(original.startsWith(`${child.pid}\n`)).toBe(true)
      unlinkSync(lockPath)
      writeFileSync(lockPath, "replacement-owner\n", { encoding: "utf8", mode: 0o600 })
      writeFileSync(release, "go")
      await child.exited
      expect(child.exitCode).toBe(0)
      expect(existsSync(lockPath)).toBe(true)
      expect(readFileSync(lockPath, "utf8")).toBe("replacement-owner\n")
    } finally {
      child.kill()
      await child.exited
    }
  })

  test("#given a holder killed inside the lock #when another process acquires #then the dead owner's lock is reclaimed", async () => {
    const { lockPath } = freshDir()
    const ready = join(lockPath, "..", "ready")
    const release = join(lockPath, "..", "release-never-written")
    const child = Bun.spawn({
      cmd: [process.execPath, "-e", lockChildSource(), lockPath, ready, release],
      stdout: "ignore",
      stderr: "pipe",
    })
    await waitForFile(ready, child)
    child.kill("SIGKILL")
    await child.exited
    expect(existsSync(lockPath)).toBe(true)
    const result = await withLocalJournalLock(lockPath, async () => "acquired")
    expect(result).toBe("acquired")
    expect(existsSync(lockPath)).toBe(false)
  })

  test("#given an old payload-free lock file #when a contender acquires #then it is reclaimed and no other file is left", async () => {
    const { dir, lockPath } = freshDir()
    writeFileSync(lockPath, "", { encoding: "utf8", mode: 0o600 })
    const old = new Date(Date.now() - 6_000)
    utimesSync(lockPath, old, old)
    expect(await withLocalJournalLock(lockPath, async () => "acquired")).toBe("acquired")
    expect(readdirSync(dir)).toEqual([])
    expect(await withLocalJournalLock(lockPath, async () => "again")).toBe("again")
  })

  test.skipIf(process.platform === "win32")(
    "#given a lock write that hits the file-size limit #when acquisition fails #then no empty or partial lock remains",
    async () => {
      const { dir, lockPath } = freshDir()
      const lockUrl = new URL("./lock.ts", import.meta.url).href
      const script = `
const { withLocalJournalLock } = await import(${JSON.stringify(lockUrl)});
try {
  await withLocalJournalLock(process.env.LOCK_PATH, async () => "entered");
  console.log("ENTERED");
} catch (error) {
  console.log("FAILED", error && error.code ? error.code : String(error));
}
`
      const child = Bun.spawn({
        cmd: ["/bin/sh", "-c", 'trap "" XFSZ; ulimit -f 0; exec "$1" -e "$2"', "sh", process.execPath, script],
        env: { ...process.env, LOCK_PATH: lockPath },
        stdout: "pipe",
        stderr: "ignore",
      })
      const output = await new Response(child.stdout).text()
      await child.exited
      expect(output).toContain("FAILED")
      expect(output).toContain("EFBIG")
      expect(existsSync(lockPath)).toBe(false)
      expect(readdirSync(dir)).toEqual([])
    },
  )
})
