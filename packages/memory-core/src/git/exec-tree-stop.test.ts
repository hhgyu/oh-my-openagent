import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { ChildProcess, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GitAbortedError } from "./errors"
import { createNodeGitExec, type GitExecResult } from "./exec"
import { stopGitProcessGroup } from "./stop-git-process-group"
import { createWindowsGitTreeStopper, type GitTreeStopper } from "./stop-git-tree"

// The settlement contract of a stopped git with a process-tree stopper (taskkill on Windows), driven with an
// injected stopper so it runs on every host: nothing settles while the stop is still in flight, and an
// abort that arrives after git exited never reaches the stopper.
const tempDirs: string[] = []
const processes: ChildProcess[] = []
const strayPids: number[] = []

afterEach(async () => {
  for (const pid of strayPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // already gone
    }
  }
  for (const child of processes.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const exited = once(child, "exit")
    child.kill("SIGKILL")
    await exited
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "git-exec-tree-stop-"))
  tempDirs.push(dir)
  const init = await createNodeGitExec().run(["init", "-q"], { cwd: dir, timeoutMs: 30_000 })
  expect(init.code).toBe(0)
  return dir
}

// A pid of 0 or below would make process.kill signal a whole process group; from inside the CI PID namespace that
// group reaches the step shell outside it.
function parseHolderPid(text: string): number {
  const pid = Number(text)
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error(`hold.pid does not hold a process id: ${JSON.stringify(text)}`)
  return pid
}

async function waitFor(condition: () => boolean, budgetMs: number): Promise<void> {
  const deadline = Date.now() + budgetMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met")
    await new Promise((resolve) => setImmediate(resolve))
  }
}

describe("git tree stop settlement", () => {
  test.skipIf(process.platform === "win32")(
    "#given the kernel still reports a group with no live members at the deadline #when git is stopped #then the final sample avoids escalation",
    async () => {
      // given the fixture inherits our group; there are no processes in a group named by its own PID.
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
      processes.push(child)
      const pid = child.pid
      if (pid === undefined) throw new Error("Git group fixture did not spawn")
      const kill = process.kill.bind(process)
      const signals: Array<Parameters<typeof kill>[1]> = []
      const probe = spyOn(process, "kill").mockImplementation((target, signal) => {
        if (target !== -pid) return kill(target, signal)
        signals.push(signal)
        return true
      })
      try {
        // when
        await stopGitProcessGroup(child, 0)

        // then
        expect(signals).toEqual(["SIGTERM", 0])
      } finally {
        probe.mockRestore()
      }
    },
  )

  test("#given git closes its stdio while the tree stop is still running and a descendant lives #when the stop finishes #then the call settles only after it", async () => {
    // given
    const dir = await initRepo()
    const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: dir, stdio: "ignore" })
    processes.push(descendant)
    let settled = false
    let settledBeforeStopFinished: boolean | undefined
    let descendantAliveAtSettle: boolean | undefined
    const treeStopper: GitTreeStopper = async (child) => {
      const closed = once(child, "close")
      writeFileSync(join(dir, "release"), "")
      await closed
      await new Promise((resolve) => setImmediate(resolve))
      settledBeforeStopFinished = settled
      const descendantExit = once(descendant, "exit")
      descendant.kill("SIGKILL")
      await descendantExit
    }
    const controller = new AbortController()
    const run = createNodeGitExec({ treeStopper })
      .run(["-c", "alias.omo-wait=!echo > started; until [ -f release ]; do sleep 0.05; done", "omo-wait"], {
        cwd: dir,
        timeoutMs: 60_000,
        signal: controller.signal,
      })
      .finally(() => {
        settled = true
        descendantAliveAtSettle = descendant.exitCode === null && descendant.signalCode === null
      })
    const outcome = run.then(
      () => undefined,
      (error: unknown) => error,
    )
    await waitFor(() => existsSync(join(dir, "started")), 30_000)

    // when
    controller.abort()
    const error = await outcome

    // then
    expect(error).toBeInstanceOf(GitAbortedError)
    expect(settledBeforeStopFinished).toBe(false)
    expect(descendantAliveAtSettle).toBe(false)
  })

  test("#given git exited normally and a hook child still holds its stdout #when the caller aborts during the drain #then the exited pid is never stopped and the call settles as aborted only once the stdio closes", async () => {
    // given
    const dir = await initRepo()
    writeFileSync(
      join(dir, "hold.js"),
      'const fs = require("fs"); fs.writeFileSync("hold.pid.tmp", String(process.pid)); fs.renameSync("hold.pid.tmp", "hold.pid"); setInterval(() => {}, 1000)\n',
    )
    let stopperCalls = 0
    const treeStopper: GitTreeStopper = async () => {
      stopperCalls++
    }
    let launcher: ChildProcess | undefined
    const controller = new AbortController()
    const run: Promise<GitExecResult> = createNodeGitExec({
      treeStopper,
      onSpawn: (child) => {
        launcher = child
      },
    }).run(["-c", 'alias.omo-drain=!"$OMO_TEST_NODE" hold.js & until [ -f go ]; do sleep 0.05; done', "omo-drain"], {
      cwd: dir,
      timeoutMs: 60_000,
      exitDrainMs: 120_000,
      signal: controller.signal,
      env: { ...process.env, OMO_TEST_NODE: process.execPath.replaceAll("\\", "/") },
    })
    await waitFor(() => existsSync(join(dir, "hold.pid")), 30_000)
    const holder = parseHolderPid(readFileSync(join(dir, "hold.pid"), "utf8"))
    strayPids.push(holder)
    if (launcher === undefined) throw new Error("git was not spawned")
    // The exec's own exit listener was attached before onSpawn, so it has run once this resolves.
    const launcherExit = once(launcher, "exit")
    writeFileSync(join(dir, "go"), "")
    await launcherExit

    // when
    let settled = false
    const outcome = run.then(
      () => undefined,
      (error: unknown) => error,
    )
    void outcome.finally(() => {
      settled = true
    })
    controller.abort()
    // An abort that settled the call on the spot would have run its handlers by now.
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    const settledWhileStdioHeld = settled
    // Killing the holder closes git's stdio; the call settles on that close. (Its liveness is no signal here: in
    // a PID namespace whose init does not reap, the killed holder stays a zombie that kill(pid, 0) still finds.)
    process.kill(holder, "SIGKILL")
    const error = await outcome

    // then
    expect(stopperCalls).toBe(0)
    expect(settledWhileStdioHeld).toBe(false)
    expect(error).toBeInstanceOf(GitAbortedError)
  })

  test("#given git ends on its own as the abort arrives #when taskkill then finds no such process #then the call settles as aborted, not as a failed stop", async () => {
    // given
    const dir = await initRepo()
    const controller = new AbortController()
    const taskkillTargets: number[] = []
    const treeStopper = createWindowsGitTreeStopper(
      {},
      (_executable, args) => {
        taskkillTargets.push(Number(args[1]))
        const notFound = Object.assign(new ChildProcess(), { status: 128, signal: null })
        setImmediate(() => notFound.emit("exit", 128, null))
        return notFound
      },
      () => true,
    )

    // when
    const error = await createNodeGitExec({ treeStopper, onSpawn: () => controller.abort() })
      .run(["--version"], { cwd: dir, timeoutMs: 60_000, signal: controller.signal })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      )

    // then
    expect(error).toBeInstanceOf(GitAbortedError)
    expect(taskkillTargets).toHaveLength(1)
    expect(taskkillTargets[0]).toBeGreaterThan(0)
  })
})
