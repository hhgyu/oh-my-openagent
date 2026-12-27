import { afterEach, describe, expect, test } from "bun:test"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { RcopyBackend } from "../backends/rcopy"
import { cleanupIsolation, ensureIsolation } from "../ensure"
import { captureBaseline } from "./baseline"
import { runGit } from "./command"
import { captureDeltaPatch } from "./delta"

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function initRepo(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
  await runGit(["init", "--initial-branch=main"], { cwd: path })
  await runGit(["config", "user.email", "fixture@example.com"], { cwd: path })
  await runGit(["config", "user.name", "Fixture"], { cwd: path })
  await runGit(["config", "core.autocrlf", "false"], { cwd: path })
  await writeFile(join(path, "seed.txt"), "seed\n")
  await runGit(["add", "."], { cwd: path })
  await runGit(["commit", "-m", "seed"], { cwd: path })
}

async function fixture(): Promise<{ root: string; repo: string }> {
  const root = await mkdtemp(join(tmpdir(), "isolation-nested-"))
  roots.push(root)
  const repo = join(root, "repo")
  await initRepo(repo)
  return { root, repo }
}

function isolate(repo: string, home: string) {
  return ensureIsolation({
    repoRoot: repo,
    id: "nested",
    preferred: "rcopy",
    backends: [new RcopyBackend()],
    homeDir: home,
  })
}

describe("delta capture around nested repositories", () => {
  test("#given a gitignored repository in the checkout #when the child's work is captured #then the capture succeeds", async () => {
    // given
    const { root, repo } = await fixture()
    await writeFile(join(repo, ".gitignore"), "vendor/\n")
    await initRepo(join(repo, "vendor", "tool"))
    const baseline = await captureBaseline(repo)
    const handle = await isolate(repo, join(root, "home"))
    await writeFile(join(handle.mergedDir, "work.txt"), "done\n")

    // when
    const delta = await captureDeltaPatch(handle.mergedDir, baseline)

    // then
    expect(delta.rootPatch).toContain("work.txt")
    expect(delta.uncapturedRepos).toEqual([])
    await cleanupIsolation(handle)
  })

  test("#given a repository the child made itself #when the work is captured #then that repository is named", async () => {
    // given
    const { root, repo } = await fixture()
    const baseline = await captureBaseline(repo)
    const handle = await isolate(repo, join(root, "home"))
    await initRepo(join(handle.mergedDir, "made", "here"))

    // when
    const delta = await captureDeltaPatch(handle.mergedDir, baseline)

    // then
    expect(delta.uncapturedRepos).toEqual(["made/here"])
    await cleanupIsolation(handle)
  })

  test("#given commits that exist only in repositories under an ignored folder #when the work is captured #then those repositories are named", async () => {
    // given
    const { root, repo } = await fixture()
    await writeFile(join(repo, ".gitignore"), "vendor/\n")
    await initRepo(join(repo, "vendor", "tool"))
    await initRepo(join(repo, "vendor", "untouched"))
    const baseline = await captureBaseline(repo)
    const handle = await isolate(repo, join(root, "home"))
    await initRepo(join(handle.mergedDir, "vendor", "made"))
    // Cloning backends carry ignored folders into the copy; rcopy does not, so place them by hand.
    for (const name of ["tool", "untouched"])
      await cp(join(repo, "vendor", name), join(handle.mergedDir, "vendor", name), { recursive: true })
    const tool = join(handle.mergedDir, "vendor", "tool")
    await runGit(["switch", "-c", "side"], { cwd: tool })
    await writeFile(join(tool, "work.txt"), "work\n")
    await runGit(["add", "."], { cwd: tool })
    await runGit(["commit", "-m", "work"], { cwd: tool })
    await runGit(["switch", "main"], { cwd: tool })

    // when
    const delta = await captureDeltaPatch(handle.mergedDir, baseline)

    // then
    expect(delta.uncapturedRepos).toEqual(["vendor/made", "vendor/tool"])
    await cleanupIsolation(handle)
  })
})

describe("delta capture around ignored repositories the child made", () => {
  async function childMakes(make: (dir: string) => Promise<void>): Promise<readonly string[]> {
    const { root, repo } = await fixture()
    await writeFile(join(repo, ".gitignore"), "vendor/\n")
    const baseline = await captureBaseline(repo)
    const handle = await isolate(repo, join(root, "home"))
    const outer = join(handle.mergedDir, "vendor", "outer")
    await mkdir(outer, { recursive: true })
    await runGit(["init", "--initial-branch=main"], { cwd: outer })
    await make(outer)
    const delta = await captureDeltaPatch(handle.mergedDir, baseline)
    await cleanupIsolation(handle)
    return delta.uncapturedRepos
  }

  test("#given commits only in a repository inside an unborn one #when the work is captured #then the outer one is named", async () => {
    expect(await childMakes((outer) => initRepo(join(outer, "inner")))).toEqual(["vendor/outer"])
  })

  test("#given an unborn repository holding a file #when the work is captured #then it is named", async () => {
    expect(await childMakes((outer) => writeFile(join(outer, "draft.txt"), "draft\n"))).toEqual(["vendor/outer"])
  })

  test("#given staged work in a new repository #when the checkout gets an empty one at that path #then it is named", async () => {
    const { root, repo } = await fixture()
    await writeFile(join(repo, ".gitignore"), "vendor/\n")
    const baseline = await captureBaseline(repo)
    const handle = await isolate(repo, join(root, "home"))
    const made = join(handle.mergedDir, "vendor", "new")
    await mkdir(made, { recursive: true })
    await runGit(["init", "--initial-branch=main"], { cwd: made })
    await writeFile(join(made, "draft.txt"), "draft\n")
    await runGit(["add", "draft.txt"], { cwd: made })
    const later = join(repo, "vendor", "new")
    await mkdir(later, { recursive: true })
    await runGit(["init", "--initial-branch=main"], { cwd: later })

    const delta = await captureDeltaPatch(handle.mergedDir, baseline)

    expect(delta.uncapturedRepos).toEqual(["vendor/new"])
    await cleanupIsolation(handle)
  })

  test("#given an ignored repository that was there at launch #when it only has uncommitted content #then nothing is reported", async () => {
    const { root, repo } = await fixture()
    await writeFile(join(repo, ".gitignore"), "vendor/\n")
    const kept = join(repo, "vendor", "kept")
    await initRepo(kept)
    await writeFile(join(kept, "notes.txt"), "notes\n")
    const baseline = await captureBaseline(repo)
    const handle = await isolate(repo, join(root, "home"))

    const delta = await captureDeltaPatch(handle.mergedDir, baseline)

    expect(delta.uncapturedRepos).toEqual([])
    await cleanupIsolation(handle)
  })

  test("#given an empty new repository #when the work is captured #then nothing is reported", async () => {
    expect(await childMakes(async () => {})).toEqual([])
  })
})

describe("delta capture around submodules", () => {
  async function withSubmodule(): Promise<{ root: string; repo: string }> {
    const { root, repo } = await fixture()
    const library = join(root, "library")
    await initRepo(library)
    await runGit(["-c", "protocol.file.allow=always", "submodule", "add", library, "lib"], { cwd: repo })
    await runGit(["commit", "-m", "submodule"], { cwd: repo })
    return { root, repo }
  }

  async function initSubmodule(dir: string): Promise<void> {
    await runGit(["-c", "protocol.file.allow=always", "submodule", "update", "--init"], { cwd: dir })
  }

  test("#given a submodule the child only checked out #when the work is captured #then nothing is reported", async () => {
    const { root, repo } = await withSubmodule()
    const baseline = await captureBaseline(repo)
    const handle = await isolate(repo, join(root, "home"))
    await initSubmodule(handle.mergedDir)

    const delta = await captureDeltaPatch(handle.mergedDir, baseline)

    expect(delta.uncapturedRepos).toEqual([])
    await cleanupIsolation(handle)
  })

  test("#given a submodule the child edited #when the work is captured #then the submodule is named", async () => {
    const { root, repo } = await withSubmodule()
    const baseline = await captureBaseline(repo)
    const handle = await isolate(repo, join(root, "home"))
    await initSubmodule(handle.mergedDir)
    await writeFile(join(handle.mergedDir, "lib", "seed.txt"), "edited\n")

    const delta = await captureDeltaPatch(handle.mergedDir, baseline)

    expect(delta.uncapturedRepos).toEqual(["lib"])
    await cleanupIsolation(handle)
  })
})

describe("running git in a folder that is gone", () => {
  test("#given a missing working folder #when git runs #then the folder is reported, not a missing git", async () => {
    const { root } = await fixture()
    const gone = join(root, "gone")

    await expect(runGit(["status"], { cwd: gone })).rejects.toThrow(`missing folder: ${gone}`)
  })
})
