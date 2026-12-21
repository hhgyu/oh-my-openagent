import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdtempSync, readFileSync, readlinkSync, realpathSync, watch } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runProcessTree, runToCompletion } from "./process-tree"
import { removeTreeSync } from "./remove-tree"

const GRANDCHILD_START_TIMEOUT_MS = 10_000

test("#given a stalled kill command #when its budget expires #then the caller can fall back before the test deadline", async () => {
  expect(await runToCompletion(process.execPath, ["-e", "setInterval(() => {}, 60000)"])).toBe(false)
})

// /proc shows which directory a process holds as its cwd: the handle Windows refuses to delete under (#16444).
describe.skipIf(process.platform !== "linux")("runProcessTree", () => {
  test("#given a grandchild holding the fixture as its cwd #when the deadline fires #then the whole tree is released before the run settles", async () => {
    // given
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), "omo-process-tree-")))
    const watcher = watch(fixture)
    const grandchildStarted = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`grandchild never wrote its pid in ${GRANDCHILD_START_TIMEOUT_MS} ms`)),
        GRANDCHILD_START_TIMEOUT_MS,
      )
      watcher.on("change", (_event, name) => {
        if (name !== "grandchild.pid") return
        clearTimeout(timer)
        resolve()
      })
    }).finally(() => watcher.close())
    const deadline = new AbortController()
    const run = runProcessTree(
      "sh",
      ["-c", "sleep 300 & echo $! > grandchild.pid.tmp && mv grandchild.pid.tmp grandchild.pid; wait"],
      { cwd: fixture, deadline: deadline.signal },
    )
    onTestFinished(async () => {
      deadline.abort()
      try {
        await run
      } finally {
        watcher.close()
        removeTreeSync(fixture)
      }
    })
    await grandchildStarted
    const grandchild = Number(readFileSync(join(fixture, "grandchild.pid"), "utf8").trim())
    expect(readlinkSync(`/proc/${grandchild}/cwd`)).toBe(fixture)

    // when
    deadline.abort()
    const result = await run

    // then
    expect({ timedOut: result.timedOut, released: result.released }).toEqual({ timedOut: true, released: true })
  })
})
