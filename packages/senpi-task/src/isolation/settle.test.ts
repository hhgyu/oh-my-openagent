import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { cleanupIsolationProjects, tempGitRepo } from "../manager/__fixtures__/isolation-fakes"
import { prepareIsolation } from "./prepare"
import { createIsolationRuntime } from "./runtime"
import { settleIsolation } from "./settle"

afterEach(cleanupIsolationProjects)

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}

describe("the mark that lets a sweep delete a clone", () => {
  test("#given a nested repository whose patch cannot be applied #when the run is settled #then the clone is not marked", async () => {
    // given
    const fixture = tempGitRepo()
    const nested = join(fixture.repoRoot, "lib")
    mkdirSync(nested)
    git(nested, "init", "--initial-branch=main")
    git(nested, "config", "user.email", "fixture@example.com")
    git(nested, "config", "user.name", "Fixture")
    git(nested, "config", "core.autocrlf", "false")
    writeFileSync(join(nested, "a.txt"), "base\n")
    git(nested, "add", ".")
    git(nested, "commit", "-m", "seed")
    const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
    const baseline = await runtime.captureBaseline(fixture.repoRoot)
    const handle = await runtime.ensure({ repoRoot: fixture.repoRoot, id: "st_40000002", preferred: "auto" })
    writeFileSync(join(handle.mergedDir, "root.txt"), "child\n")
    writeFileSync(join(handle.mergedDir, "lib", "a.txt"), "child\n")
    writeFileSync(join(nested, "a.txt"), "parent\n")
    git(nested, "commit", "-am", "parent moved on")

    // when
    const result = await settleIsolation({
      runtime,
      stateDir: join(fixture.projectDir, "state"),
      taskId: "st_40000002",
      isolation: {
        backend: handle.backend,
        base_dir: handle.baseDir,
        merged_dir: handle.mergedDir,
        mode: "patch",
        apply: true,
      },
      baseline,
      claimApply: () => true,
    })

    // then
    expect(result.partial).toBe(true)
    expect(await runtime.readSaved(handle.baseDir)).toBeNull()
  })

  test("#given an ignored repository the clone left out #when the child makes its own there #then the clone is not marked and stays", async () => {
    // given
    const fixture = tempGitRepo()
    writeFileSync(join(fixture.repoRoot, ".gitignore"), "vendor/\n")
    const inCheckout = join(fixture.repoRoot, "vendor", "tool")
    mkdirSync(inCheckout, { recursive: true })
    git(inCheckout, "init", "--initial-branch=main")
    const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
    const stateDir = join(fixture.projectDir, "state")
    const prepared = await prepareIsolation({
      runtime,
      cwd: fixture.repoRoot,
      taskId: "st_40000003",
      stateDir,
      backend: "rcopy",
      mode: "patch",
      apply: true,
      hostPid: process.pid,
    })
    if (!prepared.ok) throw new Error(prepared.reason)
    const made = join(prepared.handle.mergedDir, "vendor", "tool")
    mkdirSync(made, { recursive: true })
    git(made, "init", "--initial-branch=main")
    writeFileSync(join(made, "work.txt"), "only copy\n")
    git(made, "add", "work.txt")

    // when
    await settleIsolation({
      runtime,
      stateDir,
      taskId: "st_40000003",
      isolation: prepared.spec,
      baseline: prepared.baseline,
      claimApply: () => true,
    })

    // then
    expect(await runtime.readSaved(prepared.handle.baseDir)).toBeNull()
    expect(existsSync(join(made, "work.txt"))).toBe(true)
  })
})
