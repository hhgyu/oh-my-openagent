import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync, type FSWatcher } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { watchPathCreated } from "./path-created-watch"
import { watchHeadLog } from "./watch-head-log"

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

function trackedWatcher() {
  let closeCount = 0
  return Object.assign(new EventEmitter(), {
    close: () => {
      closeCount += 1
    },
    closed: () => closeCount,
  })
}

function watcherAt(watchers: ReturnType<typeof trackedWatcher>[], index: number) {
  const watcher = watchers[index]
  if (watcher === undefined) throw new Error(`watcher ${index} was not created`)
  return watcher
}

async function within<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 3_000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

test("watchHeadLog arms a direct watch and runs a cycle when logs/HEAD appears between the two existence checks", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-appeared-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(gitDir, { recursive: true })
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    (target, onCreated, onError) => {
      mkdirSync(join(gitDir, "logs"), { recursive: true })
      writeFileSync(target, "0000 1111 commit 1\n")
      return watchPathCreated(
        target,
        onCreated,
        (path) => {
          throw new Error(`unexpected directory watch of ${path}`)
        },
        onError,
      )
    },
  )
  try {
    expect(warnings).toEqual([])
    expect(watchers).toHaveLength(1)
    expect(cycles).toBe(1)
  } finally {
    stop()
  }
  expect(watcherAt(watchers, 0).closed()).toBe(1)
})

test("watchHeadLog re-arms a direct watch and runs a cycle when the watch reports an error while the reflog exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-error-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
  )
  try {
    expect(watchers).toHaveLength(1)
    expect(cycles).toBe(0)
    watcherAt(watchers, 0).emit("error", new Error("watch failed"))
    expect(watchers).toHaveLength(2)
    expect(watcherAt(watchers, 0).closed()).toBe(1)
    expect(cycles).toBe(1)
    expect(warnings).toEqual([])
  } finally {
    stop()
  }
  expect(watcherAt(watchers, 1).closed()).toBe(1)
  watcherAt(watchers, 1).emit("change")
  watcherAt(watchers, 1).emit("error", new Error("after stop"))
  expect(cycles).toBe(1)
  expect(warnings).toEqual([])
})

test("watchHeadLog re-arms a direct watch and runs a cycle when arming fails while the reflog exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-arm-error-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let attempts = 0
  let cycles = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      attempts += 1
      if (attempts === 1) throw new Error("cannot watch yet")
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
  )
  try {
    expect(attempts).toBe(2)
    expect(watchers).toHaveLength(1)
    expect(cycles).toBe(1)
    expect(warnings).toEqual([])
  } finally {
    stop()
  }
})

test("watchHeadLog warns instead of staying silent when arming keeps failing for an existing reflog", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-arm-fail-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  let attempts = 0
  const stop = watchHeadLog(
    gitDir,
    () => undefined,
    (message) => warnings.push(message),
    () => {
      attempts += 1
      throw new Error("cannot watch")
    },
  )
  stop()
  expect(attempts).toBe(2)
  expect(warnings).toHaveLength(1)
})

test("watchHeadLog stop while waiting for logs/HEAD closes the creation watch and calls nothing afterwards", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-stop-wait-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(gitDir, { recursive: true })
  const warnings: string[] = []
  let createdStopped = 0
  let created: (() => void) | undefined
  let cycles = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    undefined,
    (_target, onCreated) => {
      created = onCreated
      return () => {
        createdStopped += 1
      }
    },
  )
  stop()
  expect(createdStopped).toBe(1)
  created?.()
  expect(cycles).toBe(0)
  expect(warnings).toEqual([])
})

test("watchHeadLog stop during error recovery closes the re-armed watch and calls nothing afterwards", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-stop-recovery-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  let stop: () => void = () => undefined
  stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
      stop()
    },
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
  )
  try {
    expect(watchers).toHaveLength(1)
    watcherAt(watchers, 0).emit("error", new Error("watch failed"))
    expect(watchers).toHaveLength(2)
    expect(watcherAt(watchers, 1).closed()).toBe(1)
    expect(cycles).toBe(1)
    expect(warnings).toEqual([])
    watcherAt(watchers, 1).emit("change")
    watcherAt(watchers, 1).emit("error", new Error("after stop"))
    expect(cycles).toBe(1)
    expect(watchers).toHaveLength(2)
    expect(warnings).toEqual([])
  } finally {
    stop()
  }
})

test("watchHeadLog arms the direct watch when the reflog appears while the creation watch is armed", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-created-during-arm-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(gitDir, { recursive: true })
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  let createdStopped = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    (target) => {
      mkdirSync(join(gitDir, "logs"), { recursive: true })
      writeFileSync(target, "0000 1111 commit 1\n")
      return () => {
        createdStopped += 1
      }
    },
  )
  try {
    expect(warnings).toEqual([])
    expect(createdStopped).toBe(1)
    expect(watchers).toHaveLength(1)
    expect(cycles).toBe(1)
  } finally {
    stop()
  }
  expect(watcherAt(watchers, 0).closed()).toBe(1)
})

test("watchHeadLog falls back to the creation watch when the reflog vanishes while its direct watch is armed", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-vanished-during-arm-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let createdWatches = 0
  const stop = watchHeadLog(
    gitDir,
    () => undefined,
    (message) => warnings.push(message),
    (path) => {
      rmSync(path)
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    () => {
      createdWatches += 1
      return () => undefined
    },
  )
  try {
    expect(warnings).toEqual([])
    expect(watcherAt(watchers, 0).closed()).toBe(1)
    expect(createdWatches).toBe(1)
  } finally {
    stop()
  }
})

test("watchHeadLog bounds a reflog that keeps vanishing before the direct watch arms", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-rearm-catch-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(gitDir, { recursive: true })
  const warnings: string[] = []
  let attempts = 0
  const stop = watchHeadLog(
    gitDir,
    () => undefined,
    (message) => warnings.push(message),
    (path) => {
      attempts += 1
      rmSync(path, { force: true })
      throw new Error("the reflog vanished")
    },
    (target, onCreated) => {
      mkdirSync(join(gitDir, "logs"), { recursive: true })
      writeFileSync(target, "0000 1111 commit 1\n")
      onCreated()
      return () => undefined
    },
  )
  stop()
  expect(attempts).toBeGreaterThan(1)
  expect(attempts).toBeLessThan(10)
  expect(warnings).toHaveLength(1)
})

test("watchHeadLog bounds a reflog that keeps vanishing while the direct watch is armed", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-rearm-vanish-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  let attempts = 0
  let createdWatches = 0
  const stop = watchHeadLog(
    gitDir,
    () => undefined,
    (message) => warnings.push(message),
    (path) => {
      attempts += 1
      rmSync(path, { force: true })
      return trackedWatcher() as unknown as FSWatcher
    },
    (target, onCreated) => {
      createdWatches += 1
      mkdirSync(join(gitDir, "logs"), { recursive: true })
      writeFileSync(target, "0000 1111 commit 1\n")
      onCreated()
      return () => undefined
    },
  )
  stop()
  expect(attempts).toBeGreaterThan(1)
  expect(attempts).toBeLessThan(10)
  expect(createdWatches).toBeGreaterThan(1)
  expect(warnings).toHaveLength(1)
})

test("watchHeadLog re-arms directly when arming fails for an existing reflog instead of waiting for creation", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-rearm-existing-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let attempts = 0
  let cycles = 0
  let createdWatches = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      attempts += 1
      if (attempts === 1) throw new Error("cannot watch yet")
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    () => {
      createdWatches += 1
      return () => undefined
    },
  )
  try {
    expect(attempts).toBe(2)
    expect(watchers).toHaveLength(1)
    expect(cycles).toBe(1)
    expect(createdWatches).toBe(0)
    expect(warnings).toEqual([])
  } finally {
    stop()
  }
})

test("watchHeadLog re-arms directly when the watch errors for an existing reflog instead of waiting for creation", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-error-existing-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  await writeFile(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  let createdWatches = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    () => {
      createdWatches += 1
      return () => undefined
    },
  )
  try {
    expect(watchers).toHaveLength(1)
    watcherAt(watchers, 0).emit("error", new Error("watch failed"))
    expect(watchers).toHaveLength(2)
    expect(watcherAt(watchers, 0).closed()).toBe(1)
    expect(cycles).toBe(1)
    expect(createdWatches).toBe(0)
    expect(warnings).toEqual([])
  } finally {
    stop()
  }
})
function replaceReflog(path: string): void {
  writeFileSync(`${path}.new`, "0000 2222 expire\n")
  renameSync(`${path}.new`, path)
}

async function reflogRepo(): Promise<{ gitDir: string; headLog: string }> {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-replaced-"))
  dirs.push(root)
  const gitDir = join(root, ".git")
  await mkdir(join(gitDir, "logs"), { recursive: true })
  const headLog = join(gitDir, "logs", "HEAD")
  await writeFile(headLog, "0000 1111 commit 1\n")
  return { gitDir, headLog }
}

test("watchHeadLog moves the watch to the new file when the reflog is replaced while it is armed", async () => {
  const { gitDir } = await reflogRepo()
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  let cycles = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    () => undefined,
    (path) => {
      if (watchers.length === 0) replaceReflog(path)
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
  )
  expect(watchers).toHaveLength(2)
  expect(watcherAt(watchers, 0).closed()).toBe(1)
  expect(watcherAt(watchers, 1).closed()).toBe(0)
  expect(cycles).toBe(1)
  stop()
})

test("watchHeadLog moves the watch when the reflog is replaced inside the readiness window", async () => {
  const { gitDir, headLog } = await reflogRepo()
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  const windows: (() => void)[] = []
  let cycles = 0
  const stop = watchHeadLog(
    gitDir,
    () => {
      cycles += 1
    },
    () => undefined,
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    undefined,
    (run) => {
      windows.push(run)
      return () => undefined
    },
  )
  replaceReflog(headLog)
  windows.shift()?.()
  expect(watchers).toHaveLength(2)
  expect(watcherAt(watchers, 0).closed()).toBe(1)
  expect(cycles).toBe(1)
  windows.shift()?.()
  expect(watchers).toHaveLength(2)
  expect(windows).toEqual([])
  stop()
})

test("#17183: watchHeadLog arms before logs/HEAD exists and notices real git commits", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-watch-17183-"))
  dirs.push(root)
  const repo = join(root, "repo")
  const gitDir = join(repo, ".git")
  expect(spawnSync("git", ["init", "-q", "--template=", repo]).status).toBe(0)
  expect(existsSync(join(gitDir, "logs", "HEAD"))).toBe(false)
  const warnings: string[] = []
  let hits = 0
  const firstHit = Promise.withResolvers<void>()
  const secondHit = Promise.withResolvers<void>()
  let secondCommitStarted = false
  const commit = (file: string, message: string): void => {
    writeFileSync(join(repo, file), `${message}\n`)
    expect(spawnSync("git", ["-C", repo, "add", file]).status).toBe(0)
    expect(
      spawnSync("git", [
        "-C",
        repo,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "commit",
        "-q",
        "-m",
        message,
      ]).status,
    ).toBe(0)
  }
  const stop = watchHeadLog(
    gitDir,
    () => {
      hits += 1
      if (hits === 1) {
        firstHit.resolve()
        // A real commit that lands right after the reflog appears must be noticed too.
        secondCommitStarted = true
        commit("second.txt", "second commit")
      } else if (secondCommitStarted) {
        secondHit.resolve()
      }
    },
    (m) => warnings.push(m),
  )
  try {
    expect(warnings).toEqual([])
    commit("first.txt", "first commit")
    await within(firstHit.promise, "first commit watch did not fire")
    await within(secondHit.promise, "second commit watch did not fire")
    expect(hits).toBeGreaterThanOrEqual(2)
  } finally {
    stop()
  }
})

function identityWatch(identify: (call: number) => string) {
  const root = join(tmpdir(), `omo-watch-stat-${process.pid}-${dirs.length}`)
  dirs.push(root)
  const gitDir = join(root, ".git")
  mkdirSync(join(gitDir, "logs"), { recursive: true })
  writeFileSync(join(gitDir, "logs", "HEAD"), "0000 1111 commit 1\n")
  const warnings: string[] = []
  const watchers: ReturnType<typeof trackedWatcher>[] = []
  const windows: (() => void)[] = []
  let calls = 0
  const stop = watchHeadLog(
    gitDir,
    () => undefined,
    (message) => warnings.push(message),
    () => {
      const watcher = trackedWatcher()
      watchers.push(watcher)
      return watcher as unknown as FSWatcher
    },
    undefined,
    (run) => {
      windows.push(run)
      return () => undefined
    },
    () => identify(++calls),
  )
  return { warnings, watchers, windows, stop, open: () => watchers.filter((watcher) => watcher.closed() === 0).length }
}

const denied = (): never => {
  throw Object.assign(new Error("EACCES: permission denied, stat"), { code: "EACCES" })
}

test("#given the reflog cannot be read right after arming #when it reads again #then the watch is closed and armed anew", () => {
  // call 1 is before arming, call 2 right after
  const watch = identityWatch((call) => (call === 2 ? denied() : "file"))

  expect(watch.watchers).toHaveLength(2)
  expect(watcherAt(watch.watchers, 0).closed()).toBe(1)
  expect(watch.open()).toBe(1)
  expect(watch.warnings).toEqual([])
  watch.stop()
})

test("#given the reflog stays unreadable after arming #when the watch starts #then no handle stays open and it warns", () => {
  const watch = identityWatch((call) => (call === 1 ? "file" : denied()))

  expect(watch.open()).toBe(0)
  expect(watch.warnings).toEqual([expect.stringContaining("EACCES")])
  watch.stop()
})

test("#given the reflog becomes unreadable #when the delayed check runs #then it does not throw, closes the watch and warns", () => {
  let readable = true
  const watch = identityWatch(() => (readable ? "file" : denied()))
  readable = false

  expect(() => watch.windows.shift()?.()).not.toThrow()

  expect(watch.open()).toBe(0)
  expect(watch.warnings).toEqual([expect.stringContaining("EACCES")])
  watch.stop()
})
