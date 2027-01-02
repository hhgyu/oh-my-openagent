import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { npmPackage } from "./npm-package-fixture"

// A cold engine start warms the new runtime snapshot in a child that loads every extension, and kills that child
// after 30 s. The limit only holds if the child the engine started is the process doing the work.
const START_MS = 240_000

/** Blocks the warm-up child for good, after saying who it is and what a process it starts inherits. */
const blockingExtension = (report: string) => `import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"

export default function () {
  if (process.env.SENPI_RUNTIME_PREPARE_CHILD !== "1") return
  const script = "process.stdout.write(String(process.env.SENPI_CLI_ISOLATED_CHILD))"
  const ask = (args) => spawnSync(process.execPath, [...args, "-e", script], { encoding: "utf8" }).stdout
  writeFileSync(
    ${JSON.stringify(report)},
    JSON.stringify({ pid: process.pid, ppid: process.ppid, child: ask([]), sameOptions: ask(process.execArgv) }),
  )
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
}
`

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// POSIX only: the orphan this guards against is looked up by pid and the launch is ended by its process group.
describe.skipIf(process.platform === "win32")("the warm-up child of a cold start on Bun", () => {
  let home = ""
  let engine: ChildProcessWithoutNullStreams | undefined
  let warmUp: { pid: number; ppid: number; child: string; sameOptions: string } | undefined

  // One cold start, over once the engine answers: it does so only after the warm-up child is gone.
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omo-warm-"))
    mkdirSync(join(home, "tmp"))
    const report = join(home, "warm-up.json")
    const extension = join(home, "blocking.ts")
    writeFileSync(extension, blockingExtension(report))
    const agentDir = join(home, "agent")
    engine = spawn(process.execPath, [join(npmPackage(home, extension), "bin", "omo.js"), "--mode", "rpc"], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        TMPDIR: join(home, "tmp"),
        OMO_CODING_AGENT_DIR: agentDir,
        SENPI_CODING_AGENT_DIR: agentDir,
      },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stderr = ""
    engine.stderr.on("data", (chunk) => {
      stderr += chunk.toString()
    })
    const answered = Promise.withResolvers<void>()
    let stdout = ""
    engine.stdout.on("data", (chunk) => {
      stdout += chunk.toString()
      if (stdout.includes('"boot-check"')) answered.resolve()
    })
    engine.stdin.write(`${JSON.stringify({ id: "boot-check", type: "get_state" })}\n`)
    const timer = setTimeout(
      () => answered.reject(new Error(`the engine never answered: ${stderr.slice(-1500)}`)),
      START_MS,
    )
    try {
      await answered.promise
    } finally {
      clearTimeout(timer)
    }
    warmUp = JSON.parse(readFileSync(report, "utf8"))
  }, START_MS + 60_000)

  afterAll(() => {
    if (warmUp && isRunning(warmUp.pid)) process.kill(warmUp.pid, "SIGKILL")
    if (engine?.pid !== undefined && engine.exitCode === null) process.kill(-engine.pid, "SIGKILL")
    rmSync(home, { recursive: true, force: true })
  })

  test("is the process the engine's time limit kills, and hands no isolation marker on", () => {
    expect(warmUp).toEqual({
      pid: expect.any(Number),
      ppid: engine?.pid ?? 0,
      child: "undefined",
      sameOptions: "undefined",
    })
    expect(isRunning(warmUp?.pid ?? 0)).toBe(false)
  })
})
