import { afterAll, beforeAll, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTree } from "../../../../test-support/remove-tree"
import { runMemoryRepoMaintenance } from "./repo-maintenance"
import { disableFixtureAutoMaintenance } from "./test-repo-config.test-support"

const root = mkdtempSync(join(tmpdir(), "memory-transfer-packs-"))
const source = join(root, "source")
const target = join(root, "target")
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true })

beforeAll(() => {
  for (const dir of [source, target]) {
    mkdirSync(dir)
    git(dir, "init", "-q")
    disableFixtureAutoMaintenance(dir)
    git(dir, "config", "core.hooksPath", join(root, "no-hooks"))
  }
  git(target, "config", "fetch.unpackLimit", "1")
  writeFileSync(join(source, "memory"), "stable memory content\n")
  git(source, "add", "memory")
  for (let round = 1; round <= 64; round++) {
    git(
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.org",
      "commit",
      ...(round === 1 ? [] : ["--amend"]),
      "--allow-empty",
      "-qm",
      `retention round ${round}`,
    )
    git(target, "fetch", "--no-tags", source, "+HEAD:refs/heads/sync")
    if (round === 1) git(target, "update-ref", "refs/qa/first-commit", "sync")
  }
}, 60_000)

afterAll(async () => {
  await removeTree(root)
})

test("#given repeated fetches of rewritten memory history #when maintenance reaches 64 packs #then it folds them without losing accessible objects", async () => {
  const firstCommit = git(target, "rev-parse", "refs/qa/first-commit").trim()
  git(target, "update-ref", "-d", "refs/qa/first-commit", firstCommit)
  expect(git(target, "count-objects", "-v")).toMatch(/^packs: 64$/m)

  const signal = new AbortController().signal
  const options = { minLooseObjects: 2_000, timeoutMs: 60_000, signal }
  await runMemoryRepoMaintenance(async (args, timeoutMs, commandSignal) => {
    expect(timeoutMs).toBe(options.timeoutMs)
    expect(commandSignal).toBe(signal)
    return { stdout: git(target, ...args) }
  }, options)

  expect(git(target, "count-objects", "-v")).toMatch(/^packs: 1$/m)
  expect(git(target, "show", "sync:memory")).toBe("stable memory content\n")
  expect(git(target, "show", `${firstCommit}:memory`)).toBe("stable memory content\n")
})
