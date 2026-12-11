import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { loadGoalEngine } from "./engine"
import { createHash } from "node:crypto"
import {
  goalStoreDir,
  goalStoreFile,
  goalStoreRef,
  goalStoreRoot,
  isReservedGoalDirectory,
  foldedPath,
  physicalPath,
  resolvedPath,
  samePhysicalPath,
} from "./store-ref"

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
      expect(aliasStore.startsWith(join(tmpdir(), "omo-opencode-v2-goal"))).toBe(true)
      expect(reserved).toEqual([true, true, true, false])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("#given a project whose .omo resolves into the OmO home #when its goal store is located #then the store is the temp bucket and nothing is created under the OmO home", () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-dest-"))
    try {
      const home = join(base, "home")
      mkdirSync(join(home, ".omo", "desktop"), { recursive: true })
      const project = join(base, "project")
      mkdirSync(project)
      symlinkSync(join(home, ".omo", "desktop"), join(project, ".omo"), "junction")

      // when
      const store = goalStoreDir(project, home)

      // then
      expect(store.startsWith(join(tmpdir(), "omo-opencode-v2-goal"))).toBe(true)
      expect(isReservedGoalDirectory(join(project, ".omo", "goal"), home)).toBe(true)
      expect(readdirSync(join(home, ".omo", "desktop"))).toEqual([])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("#given a project directory inside the OmO home #when its goal store is located #then it is the temp bucket even though its .omo/goal links to a directory outside the OmO home", () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-reserved-root-"))
    try {
      const home = join(base, "home")
      const project = join(home, ".omo", "projects", "inside")
      const outside = join(base, "outside-goal")
      mkdirSync(join(project, ".omo"), { recursive: true })
      mkdirSync(outside)
      symlinkSync(outside, join(project, ".omo", "goal"), "junction")

      // when
      const store = goalStoreDir(project, home)

      // then
      expect(isReservedGoalDirectory(join(project, ".omo", "goal"), home)).toBe(false)
      expect(store.startsWith(join(tmpdir(), "omo-opencode-v2-goal"))).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("#given a directory whose name starts with two dots inside the OmO home, and a temp directory inside the OmO home #when they are checked #then both are reserved and no store is chosen there", () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-dots-"))
    const saved = { TMPDIR: process.env["TMPDIR"], TEMP: process.env["TEMP"], TMP: process.env["TMP"] }
    try {
      const home = join(base, "home")
      const reservedTemp = join(home, ".omo", "desktop")
      mkdirSync(join(home, ".omo", "..cache"), { recursive: true })
      mkdirSync(reservedTemp, { recursive: true })

      // when
      const dots = isReservedGoalDirectory(join(home, ".omo", "..cache", "goal"), home)
      for (const name of ["TMPDIR", "TEMP", "TMP"]) process.env[name] = reservedTemp
      const choose = () => goalStoreDir(home, home)

      // then
      expect(dots).toBe(true)
      expect(choose).toThrow("no goal store outside the OmO home")
      expect(readdirSync(reservedTemp)).toEqual([])
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("#given the home directory written with different casing #when its temp bucket is located #then the bucket key is the one earlier releases used for that spelling", () => {
    // given
    const home = mkdtempSync(join(tmpdir(), "v2-goal-Home-"))
    try {
      const spelled = process.platform === "win32" ? home.toUpperCase() : home

      // when
      const store = goalStoreDir(spelled, home)

      // then
      const key = createHash("sha256").update(resolve(spelled)).digest("hex").slice(0, 24)
      expect(store).toBe(join(tmpdir(), "omo-opencode-v2-goal", key))
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("#given a mixed-case directory under a linked parent #when its resolved path is derived from the parent's #then it equals the resolved path, with case kept until folded", () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-child-"))
    try {
      const target = join(base, "target")
      mkdirSync(join(target, "Mixed.Case"), { recursive: true })
      symlinkSync(target, join(base, "alias"), "junction")
      const parent = join(base, "alias")

      // when
      const derived = join(resolvedPath(parent), "Mixed.Case")

      // then
      expect(derived).toBe(resolvedPath(join(target, "Mixed.Case")))
      expect(foldedPath(derived)).toBe(physicalPath(join(parent, "Mixed.Case")))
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
