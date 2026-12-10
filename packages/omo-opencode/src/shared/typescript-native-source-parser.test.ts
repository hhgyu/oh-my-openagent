import { describe, expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TypeScriptSourceParser } from "./typescript-native-source-parser"

// #13951: a test that times out makes bun kill this process's children ("killed 1 dangling process"), which includes the
// parser's native API process. The audits share one parser per file, so every later test reused the dead connection and
// failed with "Connection is closed.". The parser starts a new native process when its connection is gone.

const alive = (child: childProcess.ChildProcess): boolean => child.exitCode === null && child.signalCode === null

async function waitForExit(child: childProcess.ChildProcess, phase: "SIGKILL" | "close"): Promise<void> {
  if (!alive(child)) return
  const signal = AbortSignal.timeout(5_000)
  try {
    await once(child, "exit", { signal })
  } catch (error) {
    if (!signal.aborted) throw error
    throw new Error(`native parser process ${child.pid} did not exit within 5 s after ${phase}`, { cause: error })
  }
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ts-native-parser-"))
  const file = join(dir, "a.ts")
  writeFileSync(file, "export const answer = 42\n")
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true }, files: ["a.ts"] }))
  const spawn = spyOn(childProcess, "spawn")
  const parser = new TypeScriptSourceParser(dir)
  // The spy calls real spawn. The fixture's --cwd identifies its workers without querying the host's processes.
  const children = (): childProcess.ChildProcess[] =>
    spawn.mock.results.flatMap((result) => {
      if (result.type !== "return" || !(result.value instanceof childProcess.ChildProcess)) return []
      const args = result.value.spawnargs
      const cwd = args.indexOf("--cwd")
      return cwd >= 0 && args[cwd + 1] === dir ? [result.value] : []
    })
  return {
    file,
    parser,
    children,
    async killNativeProcess(): Promise<void> {
      const started = children()
      expect(started).toHaveLength(1)
      const [child] = started
      if (child === undefined) throw new Error("no native parser process started")
      expect(child.kill("SIGKILL")).toBe(true)
      await waitForExit(child, "SIGKILL")
    },
    async [Symbol.asyncDispose](): Promise<void> {
      try {
        await parser.close()
      } finally {
        try {
          await Promise.all(children().map((child) => waitForExit(child, "close")))
        } finally {
          spawn.mockRestore()
          rmSync(dir, { recursive: true, force: true })
        }
      }
    },
  }
}

describe("TypeScriptSourceParser after its native process is killed", () => {
  test("#given a parse started the native process #when that process is killed as a timed-out test's child #then the next parse gets a live parser", async () => {
    await using f = fixture()
    const { file, parser } = f
    expect([...(await parser.parse([file])).keys()]).toEqual([file])
    await f.killNativeProcess()
    expect([...(await parser.parse([file])).keys()]).toEqual([file])
  })

  // #13963 review L1: two parses that fail on the same dead connection start ONE replacement, and neither closes the one
  // the other is using.
  test("#given the native process was killed #when two parses fail on its connection at once #then both get the one replacement and no process leaks", async () => {
    await using f = fixture()
    const { file, parser } = f
    expect([...(await parser.parse([file])).keys()]).toEqual([file])
    await f.killNativeProcess()
    const both = await Promise.all([parser.parse([file]), parser.parse([file])])
    expect(both.map((parsed) => [...parsed.keys()])).toEqual([[file], [file]])
    expect(f.children()).toHaveLength(2)
    expect(f.children().filter(alive)).toHaveLength(1)
  })

  // #13963 review L1 (second): close() is queued behind the parses, so a close issued during a restart closes the
  // replacement too, and a parse after close never starts a new process.
  test("#given a parse is restarting on a killed process #when close() is called before it settles #then no native process is left, and a later parse does not reopen one", async () => {
    await using f = fixture()
    const { file, parser } = f
    expect([...(await parser.parse([file])).keys()]).toEqual([file])
    await f.killNativeProcess()
    const restarting = parser.parse([file])
    await parser.close()
    expect([...(await restarting).keys()]).toEqual([file])
    const started = f.children()
    expect(started).toHaveLength(2)
    await Promise.all(started.map((child) => waitForExit(child, "close")))
    await expect(parser.parse([file])).rejects.toThrow(/^TypeScriptSourceParser is closed$/)
    expect(f.children()).toHaveLength(started.length)
  })
})
