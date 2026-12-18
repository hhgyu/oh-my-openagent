import { afterEach, describe, expect, it } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"

import { filetimeFromUnixMs, holdProcess } from "./win32-process-handle"

const children: ChildProcess[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill()
})

function sleeper(): { readonly pid: number; readonly spawnedFromMs: number; readonly spawnedToMs: number } {
  const spawnedFromMs = Date.now()
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true })
  const spawnedToMs = Date.now()
  children.push(child)
  if (child.pid === undefined) throw new Error("spawn failed")
  return { pid: child.pid, spawnedFromMs, spawnedToMs }
}

describe.skipIf(process.platform !== "win32")("holdProcess spawn identity pin", () => {
  it("#given a process created inside the spawn window #when held #then the handle is claimed", async () => {
    // given
    const { pid, spawnedFromMs, spawnedToMs } = sleeper()

    // when
    const hold = await holdProcess(pid, {
      earliestTicks: filetimeFromUnixMs(spawnedFromMs),
      latestTicks: filetimeFromUnixMs(spawnedToMs + 1) - 1n,
    })

    // then
    expect(hold?.pid).toBe(pid)
    hold?.release()
  })

  it("#given a pid whose process was created before the spawn window #when held #then it is not claimed", async () => {
    // given a process that already existed when a later spawn window began, as a reused pid would
    const { pid } = sleeper()
    const later = Date.now() + 60_000

    // when
    const hold = await holdProcess(pid, {
      earliestTicks: filetimeFromUnixMs(later),
      latestTicks: filetimeFromUnixMs(later + 1_000),
    })

    // then
    expect(hold).toBeNull()
  })

  it("#given a pid created after the spawn window closed #when held #then it is not claimed", async () => {
    // given
    const { pid } = sleeper()
    const earlier = Date.now() - 60_000

    // when
    const hold = await holdProcess(pid, {
      earliestTicks: filetimeFromUnixMs(earlier - 1_000),
      latestTicks: filetimeFromUnixMs(earlier),
    })

    // then
    expect(hold).toBeNull()
  })
})
