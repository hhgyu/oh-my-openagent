import { afterEach, describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { removeTree } from "../../../../test-support/remove-tree"
import { createNodeGitExec } from "./exec"
import { GitMemoryRepo } from "./repo"

const roots: string[] = []
const exec = createNodeGitExec()

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root)))
})

async function tempRoot(): Promise<string> {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-durability-")))
  roots.push(root)
  return root
}

const open = (dir: string) => new GitMemoryRepo({ dir, agentId: "agent" }).init({ installHooks: async () => {} })

async function localFsync(dir: string): Promise<string> {
  const result = await exec.run(["config", "--local", "--get", "core.fsync"], { cwd: dir, timeoutMs: 30_000 })
  return result.stdout.trim()
}

async function withGlobalConfig<T>(root: string, content: string, task: () => Promise<T>): Promise<T> {
  const globalConfig = join(root, "global.gitconfig")
  await writeFile(globalConfig, content)
  const previous = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM }
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  try {
    return await task()
  } finally {
    if (previous.global === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = previous.global
    if (previous.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = previous.nosystem
  }
}

describe("memory repository durability", () => {
  test("#given no fsync setting anywhere #when a repository is created and when an older one is opened #then git is asked to flush committed objects", async () => {
    const root = await tempRoot()
    await withGlobalConfig(root, "", async () => {
      const dir = join(root, "memory")
      await open(dir)
      expect(await localFsync(dir)).toBe("committed")

      await exec.run(["config", "--local", "--unset", "core.fsync"], { cwd: dir, timeoutMs: 30_000 })
      await open(dir)
      expect(await localFsync(dir)).toBe("committed")
    })
  })

  test("#given the repository already has its own fsync setting #when it is opened #then that value is kept", async () => {
    const root = await tempRoot()
    await withGlobalConfig(root, "", async () => {
      const dir = join(root, "memory")
      await open(dir)
      await exec.run(["config", "--local", "core.fsync", "all"], { cwd: dir, timeoutMs: 30_000 })
      await open(dir)
      expect(await localFsync(dir)).toBe("all")
    })
  })

  for (const setting of ["fsync = all", "fsyncObjectFiles = false"]) {
    test(`#given the person's global git config has core.${setting} #when a repository is opened #then it is not overridden`, async () => {
      const root = await tempRoot()
      await withGlobalConfig(root, `[core]\n\t${setting}\n`, async () => {
        const dir = join(root, "memory")
        await open(dir)
        expect(await localFsync(dir)).toBe("")
      })
    })
  }
})
