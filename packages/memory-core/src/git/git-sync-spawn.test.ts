import { describe, expect, test } from "bun:test"

import { spawnGitSync } from "./git-sync-spawn"

describe("spawnGitSync", () => {
  test("#given no resolvable git #when run #then it reports notStarted instead of an empty result", () => {
    const result = spawnGitSync(["--version"], { env: {} }, "win32")
    expect(result).toEqual({ status: null, stdout: "", notStarted: true })
  })

  test("#given a git that runs #when run #then notStarted is absent", () => {
    const result = spawnGitSync(["--version"], { env: process.env })
    expect(result.status).toBe(0)
    expect(result.notStarted).toBeUndefined()
  })
})
