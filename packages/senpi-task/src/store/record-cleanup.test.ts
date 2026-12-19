import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { configureSharedSubunitLogger } from "@oh-my-opencode/utils"

import { TaskRecordWriteError } from "./record-error"
import { atomicReplace } from "./record-write"

const roots: string[] = []
afterEach(() => {
  configureSharedSubunitLogger(undefined)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test.each([false, true])(
  "#given a held tmp file #when cleanup fails %s #then the rename cause is retained and the lock hold is not extended",
  (cleanupFails) => {
    // given
    const root = mkdtempSync(join(tmpdir(), "task-record-cleanup-"))
    roots.push(root)
    const path = join(root, "held.json")
    const original = Object.assign(new Error("rename refused"), { code: "EPERM", errno: -4048, path })
    const logs: string[] = []
    configureSharedSubunitLogger((message, data) => logs.push(`${message} ${JSON.stringify(data)}`))
    let removals = 0
    const waits: number[] = []
    // when
    let caught: unknown
    try {
      atomicReplace(path, "{}", "win32", {
        rename: () => {
          throw original
        },
        remove: (tmp, options) => {
          removals += 1
          if (cleanupFails) throw Object.assign(new Error("cleanup refused"), { code: "EBUSY" })
          rmSync(tmp, options)
        },
        sleep: (ms) => {
          waits.push(ms)
        },
      })
    } catch (error) {
      caught = error
    }
    // then
    expect(caught).toBeInstanceOf(TaskRecordWriteError)
    if (!(caught instanceof TaskRecordWriteError)) throw new Error("expected write error")
    expect(caught.cause).toBe(original)
    expect(removals).toBe(1)
    expect(waits.reduce((total, ms) => total + ms, 0)).toBe(1270)
    expect(readdirSync(root).filter((file) => file.endsWith(".tmp"))).toHaveLength(cleanupFails ? 1 : 0)
    expect(logs).toHaveLength(cleanupFails ? 1 : 0)
    expect(existsSync(path)).toBe(false)
  },
)

test("#given a throwing logger #when cleanup fails #then the rename cause is still thrown", () => {
  // given
  const root = mkdtempSync(join(tmpdir(), "task-record-cleanup-"))
  roots.push(root)
  const path = join(root, "held.json")
  const original = Object.assign(new Error("rename refused"), { code: "ENOSPC", path })
  configureSharedSubunitLogger(() => {
    throw new Error("logger broke")
  })
  // when
  let caught: unknown
  try {
    atomicReplace(path, "{}", "linux", {
      rename: () => {
        throw original
      },
      remove: () => {
        throw Object.assign(new Error("cleanup refused"), { code: "EBUSY" })
      },
    })
  } catch (error) {
    caught = error
  }
  // then
  expect(caught).toBe(original)
})
