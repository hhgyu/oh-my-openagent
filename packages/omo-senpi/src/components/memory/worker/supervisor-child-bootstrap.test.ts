import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { removeTree } from "../../../../../../test-support/remove-tree"
import { makeSupervisorRun } from "./supervisor-manifest.test-support"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
})

describe("supervisor child bootstrap", () => {
  test("#given a released bootstrap #when it starts the model #then its signal handlers are already installed", async () => {
    // given
    const runDir = await makeSupervisorRun(roots, { mode: "inspect" })
    const bootstrap = spawn(
      process.execPath,
      [join(import.meta.dir, "__fixtures__", "bootstrap-handlers-at-spawn.ts"), runDir],
      // fd 3 is the status pipe the supervisor reads.
      { stdio: ["pipe", "ignore", "pipe", "pipe"], windowsHide: true },
    )
    let stderr = ""
    bootstrap.stderr?.on("data", (chunk) => {
      stderr += String(chunk)
    })
    bootstrap.stdio[3]?.on("data", () => {})

    // when
    const exited = new Promise<number | null>((resolve) => bootstrap.once("close", (code) => resolve(code)))
    bootstrap.stdin?.end("go")

    // then
    expect({ code: await exited, stderr }).toEqual({ code: 0, stderr: "" })
    expect(JSON.parse(await readFile(join(runDir, "handlers-at-spawn.json"), "utf8"))).toEqual({
      SIGTERM: 1,
      SIGINT: 1,
    })
  })
})
