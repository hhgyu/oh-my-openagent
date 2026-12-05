import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadGoalEngine } from "./engine"
import { isReservedGoalDirectory } from "./legacy-adoption"
import { goalStoreDir, goalStoreFile, goalStoreRef, goalStoreRoot, samePhysicalPath } from "./store-ref"

describe("V2 goal store location", () => {
  test("#given a project #when a session's store is located #then it is the project's .omo/goal, and never ~/.omo when the project is the home directory", () => {
    // given / when
    const inProject = goalStoreDir("/home/user/project", "/home/user")
    const atHome = goalStoreDir("/home/user", "/home/user")

    // then
    expect(inProject).toBe(join("/home/user/project", ".omo", "goal"))
    expect(atHome.replaceAll("\\", "/")).not.toContain("/home/user/.omo")
  })

  test("#given a session location #when its store root is resolved #then a repository project's directory wins and the global project keeps the session directory", () => {
    // given
    const worktree = { directory: "/repo-wt/feature", project: { id: "prj_1", canonical: "/repo" } }
    const outside = { directory: "/scratch", project: { id: "global", canonical: "/" } }
    const bare = { directory: "/scratch" }

    // when
    const roots = [worktree, outside, bare].map(goalStoreRoot)

    // then
    expect(roots).toEqual(["/repo", "/scratch", "/scratch"])
  })

  test("#given an alias of the home directory and paths inside the OmO home #when the store and adoption candidates are checked #then the alias stores outside home and the OmO home is never a candidate", () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-home-"))
    try {
      const home = join(base, "home")
      mkdirSync(join(home, ".omo", "desktop"), { recursive: true })
      const alias = join(base, "home-alias")
      const omoAlias = join(base, "omo-alias")
      symlinkSync(home, alias, "junction")
      symlinkSync(join(home, ".omo"), omoAlias, "junction")
      mkdirSync(join(base, "project"))

      // when
      const aliasStore = goalStoreDir(alias, home)
      const reserved = [alias, join(home, ".omo", "desktop"), omoAlias, join(base, "project")].map((directory) =>
        isReservedGoalDirectory(directory, home),
      )

      // then
      expect(samePhysicalPath(aliasStore, join(alias, ".omo", "goal"))).toBe(false)
      expect(aliasStore.startsWith(tmpdir())).toBe(true)
      expect(reserved).toEqual([true, true, true, false])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("#given the installed senpi engine #when the goal file path is computed #then it is the engine's own goalFilePath", async () => {
    // given
    const ref = goalStoreRef("/home/user/project", "ses/with space", "/home/user")

    // when
    const engine = await loadGoalEngine()

    // then
    expect(goalStoreFile(ref)).toBe(engine.store.goalFilePath(ref))
  })
})
