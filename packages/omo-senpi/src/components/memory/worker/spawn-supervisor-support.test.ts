import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as memoryFs from "@oh-my-opencode/memory-core/fs"

import { supervisorFailureCause } from "./spawn-supervisor-support"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

const KEPT_BYTES = 16 * 1024

async function errorOutput(content: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "supervisor-stderr-"))
  roots.push(root)
  const path = join(root, "supervisor-stderr.log")
  await writeFile(path, content)
  return path
}

describe("supervisorFailureCause", () => {
  test("#given output far longer than what is kept #when the cause is read #then the whole file is never loaded", async () => {
    // given
    const path = await errorOutput(`${"filler line\n".repeat(10_000)}TypeError: cannot admit\n`)
    const wholeRead = spyOn(memoryFs, "readFileSync")

    // when
    let calls = 0
    let cause: string | undefined
    try {
      cause = supervisorFailureCause(path)
      calls = wholeRead.mock.calls.length
    } finally {
      wholeRead.mockRestore()
    }

    // then
    expect(calls).toBe(0)
    expect(cause).toBe("TypeError: cannot admit")
    expect((await stat(path)).size).toBeLessThanOrEqual(KEPT_BYTES)
  })

  test("#given a last line longer than what is kept #when the cause is read #then its tail is kept and names a cause", async () => {
    // given
    const path = await errorOutput(`TypeError: ${"word ".repeat(8_000)}the end\n`)

    // when
    const cause = supervisorFailureCause(path)

    // then
    expect(cause).toContain("word word")
    const kept = await readFile(path, "utf8")
    expect(kept.endsWith("the end\n")).toBe(true)
    expect(kept.length).toBeGreaterThan(KEPT_BYTES / 2)
  })

  test("#given an over-long line cut in the middle of a secret #when the cause is read #then no part of the secret remains", async () => {
    // given
    const token = `ghp_${"a1B2c3D4".repeat(5).slice(0, 36)}`
    const rest = ` ${"word ".repeat(3_272)}`
    const path = await errorOutput(`${"x".repeat(4_000)} ${token}${rest}${"y".repeat(KEPT_BYTES - rest.length - 21)}\n`)

    // when
    const cause = supervisorFailureCause(path) ?? ""

    // then
    expect(`${cause}${await readFile(path, "utf8")}`).not.toContain(token.slice(-12))
  })

  test("#given error output with a secret split by a colour code #when the cause is read #then the secret is masked", async () => {
    // given
    const path = await errorOutput("Error: rejected ghp_AAAABBBB\u001b[mCCCCDDDD1111 by the server\n")

    // when
    const cause = supervisorFailureCause(path)

    // then
    expect(cause).toBe("Error: rejected *** by the server")
  })
})
