import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { GOAL_CONTINUATION_METADATA_KEY } from "../hooks/continuation-metadata"
import { registerGoal } from "./component"
import { loadGoalEngine } from "./engine"
import { adoptLegacyGoal, findGoalStores } from "./legacy-adoption"
import { goalStoreDir, goalStoreFile, goalStoreRef } from "./store-ref"
import { fakeGoalHost, type FakeGoalHost } from "./test-support"

const roots: string[] = []
const consoleWarn = console.warn
afterEach(() => {
  console.warn = consoleWarn
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function gitProject() {
  const base = mkdtempSync(join(tmpdir(), "v2-goal-adopt-"))
  roots.push(base)
  const git = (cwd: string, ...args: string[]) => {
    const run = Bun.spawnSync(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" })
    if (run.exitCode !== 0) throw Error(`git ${args.join(" ")}: ${run.stderr.toString()}`)
  }
  const repo = join(base, "repo")
  mkdirSync(repo)
  git(repo, "init", "-q", "-b", "main")
  git(repo, "-c", "user.email=qa@local", "-c", "user.name=qa", "commit", "-q", "--allow-empty", "-m", "init")
  const first = join(base, "wt-first")
  const second = join(base, "wt-second")
  git(repo, "worktree", "add", "-q", "-b", "first", first)
  git(repo, "worktree", "add", "-q", "-b", "second", second)
  return { base, repo, first, second, project: { id: "prj_qa", directory: repo } }
}

async function host(directory: string, project?: { id: string; directory: string }, home?: string) {
  const fake = fakeGoalHost(directory, project)
  const dispose = await registerGoal(fake.host, { timers: fake.timers, ...(home !== undefined && { home }) })
  return { fake, dispose }
}

function writeLegacy(directory: string, objective: string, updatedAt: number, status = "active") {
  const store = join(directory, ".omo", "goal")
  mkdirSync(store, { recursive: true })
  const goal = { id: `goal-${updatedAt}`, threadId: "ses_a", objective, status, tokensUsed: 0, timeUsedSeconds: 0 }
  writeFileSync(
    join(store, "ses_a.json"),
    JSON.stringify({ version: 1, goal: { ...goal, createdAt: updatedAt, updatedAt } }),
  )
  utimesSync(join(store, "ses_a.json"), updatedAt, updatedAt)
  return store
}

const workTurn = (fake: FakeGoalHost) =>
  fake.turn("ses_a", { tools: [{ tool: "bash", input: { command: "ls" }, output: "ran ls" }], text: "Worked." })

async function legacyGoal(directory: string, objective: string) {
  const earlier = await host(directory)
  await earlier.fake.call("create_goal", { objective }, "ses_a")
  await earlier.dispose()
  return join(directory, ".omo", "goal")
}

const projectGoal = (repo: string) => {
  const file = goalStoreFile(goalStoreRef(repo, "ses_a"))
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).goal : null
}

describe("V2 goal store across session locations", () => {
  test("#given a goal created while the session was in one worktree #when the session settles after moving to another worktree #then the new location's host continues the same goal", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const before = await host(first, project)
    await before.fake.call("create_goal", { objective: "port across worktrees" }, "ses_a")
    await before.dispose()
    const after = await host(second, project)
    await workTurn(after.fake)

    // when
    await after.fake.idle("ses_a")

    // then
    expect(after.fake.synthetic).toEqual([
      expect.objectContaining({ sessionID: "ses_a", metadata: { [GOAL_CONTINUATION_METADATA_KEY]: "1" } }),
    ])
    expect(projectGoal(repo)).toMatchObject({ objective: "port across worktrees", consecutiveContinuations: 1 })
    expect(existsSync(join(first, ".omo", "goal"))).toBe(false)
    await after.dispose()
  })

  test("#given a goal an earlier release left in worktree one, with full objective and history sidecars #when the upgraded session settles in worktree two #then the goal and sidecars move to the project store, the legacy file is kept as adopted, and the goal continues", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const legacyDir = await legacyGoal(first, "x".repeat(5000))
    writeFileSync(join(legacyDir, "ses_a.history.jsonl"), '{"objective":"older"}\n')
    const sidecars = ["ses_a.objective-full.txt", "ses_a.history.jsonl"]
    const legacySidecars = sidecars.map((name) => readFileSync(join(legacyDir, name), "utf8"))
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(current.fake.synthetic).toHaveLength(1)
    expect(sidecars.map((name) => readFileSync(join(repo, ".omo", "goal", name), "utf8"))).toEqual(legacySidecars)
    expect(existsSync(join(legacyDir, "ses_a.json"))).toBe(false)
    expect(existsSync(join(legacyDir, "ses_a.json.adopted"))).toBe(true)
    expect(projectGoal(repo)).toMatchObject({ consecutiveContinuations: 1 })
    await current.dispose()
  })

  test("#given a goal an earlier release left in a linked worktree #when the upgraded session settles in the main checkout #then the main checkout's host adopts and continues it", async () => {
    // given
    const { repo, first, project } = gitProject()
    await legacyGoal(first, "come back to main")
    const current = await host(repo, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(current.fake.synthetic).toHaveLength(1)
    expect(projectGoal(repo)).toMatchObject({ objective: "come back to main", consecutiveContinuations: 1 })
    await current.dispose()
  })

  test("#given a goal an earlier release stored under the session directory #when that location's host settles the session #then the goal moves to the project store and continues", async () => {
    // given
    const { repo, first, project } = gitProject()
    const legacyDir = await legacyGoal(first, "keep the legacy goal")
    const current = await host(first, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(current.fake.synthetic).toHaveLength(1)
    expect(existsSync(join(legacyDir, "ses_a.json.adopted"))).toBe(true)
    expect(projectGoal(repo)).toMatchObject({ objective: "keep the legacy goal" })
    await current.dispose()
  })

  test("#given a goal an earlier release left under a subdirectory of an older worktree #when the upgraded session settles in another worktree #then that goal is adopted and continues", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const subdirectory = join(first, "packages", "app")
    mkdirSync(subdirectory, { recursive: true })
    const legacyDir = await legacyGoal(subdirectory, "started in a package")
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(current.fake.synthetic).toHaveLength(1)
    expect(existsSync(join(legacyDir, "ses_a.json.adopted"))).toBe(true)
    expect(projectGoal(repo)).toMatchObject({ objective: "started in a package", consecutiveContinuations: 1 })
    await current.dispose()
  })

  test("#given a goal an earlier release left seven directories below an older worktree #when the upgraded session settles in another worktree #then it is adopted", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const deep = join(first, "a", "b", "c", "d", "e", "f", "g")
    mkdirSync(deep, { recursive: true })
    await legacyGoal(deep, "started deep in a worktree")
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(current.fake.synthetic).toHaveLength(1)
    expect(projectGoal(repo)).toMatchObject({ objective: "started deep in a worktree" })
    await current.dispose()
  })

  test("#given an older completed goal in the main checkout and a newer active goal in a linked worktree #when the session settles, is cleared and the host restarts #then the newer goal wins once, the replaced one is kept, and the cleared goal stays cleared", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    writeLegacy(repo, "finished long ago", 1_000, "complete")
    writeLegacy(first, "the active goal", 2_000)
    writeLegacy(second, "an even older leftover", 500)
    const current = await host(first, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")
    await current.fake.command("omo:goal", "ses_a", "clear")
    await current.dispose()
    const restarted = await host(second, project)
    await workTurn(restarted.fake)
    await restarted.fake.idle("ses_a")

    // then
    expect(current.fake.synthetic).toHaveLength(1)
    expect(String(current.fake.synthetic[0]?.["text"])).toContain("the active goal")
    const archives = readdirSync(join(repo, ".omo", "goal", "superseded"))
    expect(archives).toHaveLength(1)
    const archived = join(repo, ".omo", "goal", "superseded", archives[0] ?? "", "ses_a.json")
    expect(JSON.parse(readFileSync(archived, "utf8")).goal).toMatchObject({ objective: "finished long ago" })
    expect(projectGoal(repo)).toBeNull()
    expect(restarted.fake.synthetic).toHaveLength(0)
    await restarted.dispose()
  })

  test("#given a project sidecar linked into the OmO desktop data #when reconciliation runs #then it is refused, the desktop file is untouched, and the goal tools stay paused", async () => {
    // given
    const { base, repo, first, second, project } = gitProject()
    const home = join(base, "home")
    const desktop = join(home, ".omo", "desktop")
    mkdirSync(desktop, { recursive: true })
    writeFileSync(join(desktop, "sentinel"), "desktop data")
    const legacy = writeLegacy(first, "with history", 2_000)
    writeFileSync(join(legacy, "ses_a.history.jsonl"), '{"objective":"older"}\n')
    const projectStore = join(repo, ".omo", "goal")
    mkdirSync(projectStore, { recursive: true })
    symlinkSync(join(desktop, "sentinel"), join(projectStore, "ses_a.history.jsonl"), "file")
    const current = await host(second, project, home)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    const attempt = current.fake.call("get_goal", {}, "ses_a")
    expect(attempt).rejects.toThrow("goal tools are paused")
    await attempt.catch(() => undefined)
    expect(readFileSync(join(desktop, "sentinel"), "utf8")).toBe("desktop data")
    expect(lstatSync(join(projectStore, "ses_a.history.jsonl")).isSymbolicLink()).toBe(true)
    expect(current.fake.synthetic).toHaveLength(0)
    expect(projectGoal(repo)).toBeNull()
    await current.dispose()
  })

  test("#given a project goal file linked into the OmO desktop data #when reconciliation runs #then the desktop file is neither read into the store nor changed, and the goal tools stay paused", async () => {
    // given
    const { base, repo, first, second, project } = gitProject()
    const home = join(base, "home")
    const desktop = join(home, ".omo", "desktop")
    mkdirSync(desktop, { recursive: true })
    const sentinel = join(desktop, "sentinel.json")
    const sentinelText = JSON.stringify({
      version: 1,
      goal: { id: "x", threadId: "ses_a", objective: "desktop", status: "active", tokensUsed: 0, timeUsedSeconds: 0 },
    })
    writeFileSync(sentinel, sentinelText)
    writeLegacy(first, "the legacy goal", 2_000)
    mkdirSync(join(repo, ".omo", "goal"), { recursive: true })
    symlinkSync(sentinel, join(repo, ".omo", "goal", "ses_a.json"), "file")
    const current = await host(second, project, home)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")
    const attempt = current.fake.call("get_goal", {}, "ses_a")

    // then
    expect(attempt).rejects.toThrow("goal tools are paused")
    await attempt.catch(() => undefined)
    expect(current.fake.synthetic).toHaveLength(0)
    expect(readFileSync(sentinel, "utf8")).toBe(sentinelText)
    expect(existsSync(join(first, ".omo", "goal", "ses_a.json"))).toBe(true)
    await current.dispose()
  })

  test("#given different long objectives and histories in the project store and a newer legacy store #when the newer goal wins #then the replaced goal is archived with its own sidecars and the project store holds the winner's", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const files = (store: string) =>
      ["ses_a.json", "ses_a.objective-full.txt", "ses_a.history.jsonl"].map((name) =>
        readFileSync(join(store, name), "utf8"),
      )
    const stamp = (store: string, updatedAt: number) => {
      const file = join(store, "ses_a.json")
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      writeFileSync(file, JSON.stringify({ ...parsed, goal: { ...parsed.goal, updatedAt } }))
      utimesSync(file, updatedAt, updatedAt)
    }
    const projectStore = await legacyGoal(repo, "o".repeat(5000))
    writeFileSync(join(projectStore, "ses_a.history.jsonl"), '{"objective":"project history"}\n')
    stamp(projectStore, 1_000)
    const legacyStore = await legacyGoal(first, "n".repeat(6000))
    writeFileSync(join(legacyStore, "ses_a.history.jsonl"), '{"objective":"legacy history"}\n')
    stamp(legacyStore, 2_000)
    const replaced = files(projectStore)
    const winner = files(legacyStore)
    const winnerId = JSON.parse(winner[0] ?? "{}").goal.id
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    const archives = readdirSync(join(projectStore, "superseded"))
    expect(archives).toHaveLength(1)
    expect(files(join(projectStore, "superseded", archives[0] ?? ""))).toEqual(replaced)
    expect(files(projectStore).slice(1)).toEqual(winner.slice(1))
    expect(projectGoal(repo)).toMatchObject({ id: winnerId })
    expect(current.fake.synthetic).toHaveLength(1)
    await current.dispose()
  })

  test("#given an older active project goal, a newer legacy goal and a git outage across two settles and a user interrupt #when git recovers and the session settles again #then the outage left the project goal untouched, the newer goal wins and the interrupt blocks it", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    writeLegacy(repo, "the stale project goal", 1_000)
    writeLegacy(first, "the newer worktree goal", 2_000)
    const current = await host(second, project)
    const realGit = join(repo, ".git")
    renameSync(realGit, `${realGit}-off`)
    mkdirSync(realGit)
    const before = readFileSync(join(repo, ".omo", "goal", "ses_a.json"), "utf8")
    for (let settle = 0; settle < 2; settle++) {
      await workTurn(current.fake)
      await current.fake.idle("ses_a")
    }
    const warn = console.warn
    const refused = new Promise<void>((resolve) => {
      console.warn = (...args: unknown[]) => {
        if (args.map(String).join(" ").includes("legacy goal not adopted")) resolve()
      }
    })
    try {
      await current.fake.event("session.execution.interrupted", { sessionID: "ses_a", reason: "user" })
      await refused
    } finally {
      console.warn = warn
    }
    const during = readFileSync(join(repo, ".omo", "goal", "ses_a.json"), "utf8")
    rmSync(realGit, { recursive: true })
    renameSync(`${realGit}-off`, realGit)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(during).toBe(before)
    expect(current.fake.synthetic).toHaveLength(0)
    expect(projectGoal(repo)).toMatchObject({ objective: "the newer worktree goal", status: "blocked" })
    await current.dispose()
  })

  test("#given a linked project goal and no legacy candidate #when the goal is read #then the goal tools refuse and the linked file is never read", async () => {
    // given
    const { base, repo, second, project } = gitProject()
    const home = join(base, "home")
    const desktop = join(home, ".omo", "desktop")
    mkdirSync(desktop, { recursive: true })
    const sentinel = join(desktop, "sentinel.json")
    writeFileSync(sentinel, "not a goal")
    mkdirSync(join(repo, ".omo", "goal"), { recursive: true })
    symlinkSync(sentinel, join(repo, ".omo", "goal", "ses_a.json"), "file")
    writeFileSync(join(repo, ".omo", "goal", "ses_a.reconciled"), "{}\n")
    const current = await host(second, project, home)

    // when
    const attempt = current.fake.call("get_goal", {}, "ses_a")

    // then
    expect(attempt).rejects.toThrow("is a link")
    await attempt.catch(() => undefined)
    expect(readFileSync(sentinel, "utf8")).toBe("not a goal")
    await current.dispose()
  })

  test("#given a goal archive directory linked into the OmO desktop data #when a newer legacy goal replaces the project goal #then nothing is written under the desktop directory", async () => {
    // given
    const { base, repo, first, second, project } = gitProject()
    const home = join(base, "home")
    const desktop = join(home, ".omo", "desktop")
    mkdirSync(desktop, { recursive: true })
    writeLegacy(repo, "the older project goal", 1_000)
    writeLegacy(first, "the newer worktree goal", 2_000)
    symlinkSync(desktop, join(repo, ".omo", "goal", "superseded"), "junction")
    const current = await host(second, project, home)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(readdirSync(desktop)).toEqual([])
    expect(current.fake.synthetic).toHaveLength(0)
    expect(projectGoal(repo)).toMatchObject({ objective: "the older project goal" })
    await current.dispose()
  })

  test("#given a git project whose worktrees cannot be listed #when /omo:goal sets an objective #then it reports the refusal and stores nothing", async () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-badgit-cmd-"))
    roots.push(base)
    const project = { id: "prj_qa", directory: join(base, "broken-repo") }
    const location = join(base, "wt")
    for (const directory of [join(project.directory, ".git"), location]) mkdirSync(directory, { recursive: true })
    const current = await host(location, project)

    // when
    await current.fake.command("omo:goal", "ses_a", "a replacement objective")

    // then
    expect(JSON.stringify(current.fake.outputs)).toContain("/omo:goal is paused")
    expect(projectGoal(project.directory)).toBeNull()
    expect(existsSync(join(location, ".omo", "goal", "ses_a.json"))).toBe(false)
    await current.dispose()
  })

  test("#given a dangling link at a project sidecar path #when reconciliation runs #then it is refused and nothing is created at the link target", async () => {
    // given
    const { base, repo, first, second, project } = gitProject()
    const target = join(base, "home", ".omo", "desktop", "created-through-link")
    mkdirSync(join(base, "home", ".omo", "desktop"), { recursive: true })
    writeLegacy(first, "with a history", 2_000)
    writeFileSync(join(first, ".omo", "goal", "ses_a.history.jsonl"), '{"objective":"older"}\n')
    mkdirSync(join(repo, ".omo", "goal"), { recursive: true })
    symlinkSync(target, join(repo, ".omo", "goal", "ses_a.history.jsonl"), "file")
    const current = await host(second, project, join(base, "home"))
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(existsSync(target)).toBe(false)
    expect(current.fake.synthetic).toHaveLength(0)
    expect(projectGoal(repo)).toBeNull()
    await current.dispose()
  })

  test("#given a worktree whose .omo/goal directory is a link to another directory #when the session settles elsewhere #then that store is not read or changed", async () => {
    // given
    const { base, repo, first, second, project } = gitProject()
    const elsewhere = join(base, "elsewhere")
    writeLegacy(elsewhere, "goal behind a linked store", 2_000)
    mkdirSync(join(first, ".omo"), { recursive: true })
    symlinkSync(join(elsewhere, ".omo", "goal"), join(first, ".omo", "goal"), "junction")
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(existsSync(join(elsewhere, ".omo", "goal", "ses_a.json"))).toBe(true)
    expect(existsSync(join(elsewhere, ".omo", "goal", "ses_a.json.adopted"))).toBe(false)
    expect(projectGoal(repo)).toBeNull()
    expect(current.fake.synthetic).toHaveLength(0)
    await current.dispose()
  })

  test("#given a goal read successfully once #when its file is replaced by a link in the same host #then the next read is refused", async () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-relink-"))
    roots.push(base)
    const project = { id: "prj_plain", directory: join(base, "plain") }
    mkdirSync(project.directory)
    const sentinel = join(base, "sentinel.json")
    writeFileSync(sentinel, "outside the store")
    const current = await host(project.directory, project)
    await current.fake.call("create_goal", { objective: "read me twice" }, "ses_a")
    await current.fake.call("get_goal", {}, "ses_a")
    const file = join(project.directory, ".omo", "goal", "ses_a.json")
    rmSync(file)
    symlinkSync(sentinel, file, "file")

    // when
    const attempt = current.fake.call("get_goal", {}, "ses_a")

    // then
    expect(attempt).rejects.toThrow("is a link")
    await attempt.catch(() => undefined)
    expect(readFileSync(sentinel, "utf8")).toBe("outside the store")
    await current.dispose()
  })

  test("#given a sidecar copy that fails once after the winning goal is written #when the session settles again #then the publication resumes, restoring both sidecars before the marker", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const legacyStore = await legacyGoal(first, "r".repeat(5000))
    writeFileSync(join(legacyStore, "ses_a.history.jsonl"), '{"objective":"legacy history"}\n')
    const sidecars = ["ses_a.objective-full.txt", "ses_a.history.jsonl"]
    const legacySidecars = sidecars.map((name) => readFileSync(join(legacyStore, name), "utf8"))
    const projectStore = join(repo, ".omo", "goal")
    mkdirSync(join(projectStore, "ses_a.history.jsonl"), { recursive: true })
    const current = await host(second, project)
    await workTurn(current.fake)
    await current.fake.idle("ses_a")
    const markerAfterFailure = existsSync(join(projectStore, "ses_a.reconciled"))
    rmSync(join(projectStore, "ses_a.history.jsonl"), { recursive: true })
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(markerAfterFailure).toBe(false)
    expect(sidecars.map((name) => readFileSync(join(projectStore, name), "utf8"))).toEqual(legacySidecars)
    expect(existsSync(join(projectStore, "ses_a.reconciled"))).toBe(true)
    expect(existsSync(join(legacyStore, "ses_a.json.adopted"))).toBe(true)
    expect(current.fake.synthetic).toHaveLength(1)
    await current.dispose()
  })

  const extraWorktree = (repo: string, path: string) => {
    const run = Bun.spawnSync(["git", "worktree", "add", "-q", "-b", "extra", path], { cwd: repo, stderr: "pipe" })
    if (run.exitCode !== 0) throw Error(`git worktree add: ${run.stderr.toString()}`)
  }

  // Windows rejects trailing spaces and newlines in file names, so these two run on POSIX only.
  test.skipIf(process.platform === "win32")(
    "#given a goal an earlier release left in a worktree whose name ends with a space #when the session settles in another worktree #then that goal is adopted",
    async () => {
      // given
      const { base, repo, second, project } = gitProject()
      const spaced = join(base, "spaced-worktree ")
      extraWorktree(repo, spaced)
      writeLegacy(spaced, "left in a spaced worktree", 2_000)
      const current = await host(second, project)
      await workTurn(current.fake)

      // when
      await current.fake.idle("ses_a")

      // then
      expect(projectGoal(repo)).toMatchObject({ objective: "left in a spaced worktree" })
      expect(existsSync(join(spaced, ".omo", "goal", "ses_a.json.adopted"))).toBe(true)
      expect(current.fake.synthetic).toHaveLength(1)
      await current.dispose()
    },
  )

  test.skipIf(process.platform === "win32")(
    "#given a goal an earlier release left in a worktree whose name contains a newline #when the session settles in another worktree #then that goal is adopted",
    async () => {
      // given
      const { base, repo, second, project } = gitProject()
      const broken = join(base, "line\nbreak")
      extraWorktree(repo, broken)
      writeLegacy(broken, "left in a newline worktree", 2_000)
      const current = await host(second, project)
      await workTurn(current.fake)

      // when
      await current.fake.idle("ses_a")

      // then
      expect(projectGoal(repo)).toMatchObject({ objective: "left in a newline worktree" })
      expect(existsSync(join(broken, ".omo", "goal", "ses_a.json.adopted"))).toBe(true)
      await current.dispose()
    },
  )

  test("#given a newer legacy goal whose history sidecar is a link #when the session settles, then the link is replaced by a regular file #then nothing is published until the retry, which completes with the winner's sidecar", async () => {
    // given
    const { base, repo, first, second, project } = gitProject()
    const projectStore = writeLegacy(repo, "older canonical goal", 1_000)
    writeFileSync(join(projectStore, "ses_a.objective-full.txt"), "older full objective")
    const canonicalBefore = readFileSync(join(projectStore, "ses_a.json"), "utf8")
    const legacyStore = writeLegacy(first, "newer worktree goal", 2_000)
    const outside = join(base, "outside-history.jsonl")
    writeFileSync(outside, '{"objective":"outside"}\n')
    symlinkSync(outside, join(legacyStore, "ses_a.history.jsonl"), "file")
    const current = await host(second, project)
    await workTurn(current.fake)
    await current.fake.idle("ses_a")
    const afterRefusal = {
      canonical: readFileSync(join(projectStore, "ses_a.json"), "utf8"),
      marker: existsSync(join(projectStore, "ses_a.reconciled")),
      synthetic: current.fake.synthetic.length,
    }
    rmSync(join(legacyStore, "ses_a.history.jsonl"))
    writeFileSync(join(legacyStore, "ses_a.history.jsonl"), '{"objective":"winner history"}\n')
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(afterRefusal).toEqual({ canonical: canonicalBefore, marker: false, synthetic: 0 })
    expect(projectGoal(repo)).toMatchObject({ id: "goal-2000", objective: "newer worktree goal" })
    expect(readFileSync(join(projectStore, "ses_a.history.jsonl"), "utf8")).toBe('{"objective":"winner history"}\n')
    expect(existsSync(join(projectStore, "ses_a.objective-full.txt"))).toBe(false)
    expect(existsSync(join(projectStore, "ses_a.reconciled"))).toBe(true)
    expect(readFileSync(outside, "utf8")).toBe('{"objective":"outside"}\n')
    expect(current.fake.synthetic).toHaveLength(1)
    await current.dispose()
  })

  test("#given an older legacy goal whose history sidecar is a link and a newer project goal #when the session settles #then the session reconciles to the project goal and continues", async () => {
    // given
    const { base, repo, first, second, project } = gitProject()
    const projectStore = writeLegacy(repo, "newer project goal", 2_000)
    const legacyStore = writeLegacy(first, "older worktree goal", 1_000)
    const outside = join(base, "outside-history.jsonl")
    writeFileSync(outside, '{"objective":"outside"}\n')
    symlinkSync(outside, join(legacyStore, "ses_a.history.jsonl"), "file")
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(existsSync(join(projectStore, "ses_a.reconciled"))).toBe(true)
    expect(projectGoal(repo)).toMatchObject({ id: "goal-2000", objective: "newer project goal" })
    expect(existsSync(join(projectStore, "ses_a.history.jsonl"))).toBe(false)
    expect(existsSync(join(legacyStore, "ses_a.json"))).toBe(true)
    expect(current.fake.synthetic).toHaveLength(1)
    await current.dispose()
  })

  test("#given a goal an earlier release left under a project-local .omo subdirectory of an older worktree #when the session settles in another worktree #then that goal is adopted and continues", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const legacyStore = writeLegacy(join(first, ".omo", "scratch", "app"), "started under .omo", 2_000)
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(projectGoal(repo)).toMatchObject({ objective: "started under .omo" })
    expect(existsSync(join(legacyStore, "ses_a.json.adopted"))).toBe(true)
    expect(current.fake.synthetic).toHaveLength(1)
    await current.dispose()
  })

  test("#given a goal an earlier release left below a worktree nested under the main checkout's node_modules #when the session settles in another worktree #then that worktree is still searched and the goal is adopted", async () => {
    // given
    const { repo, second, project } = gitProject()
    const nested = join(repo, "node_modules", "wt-nested")
    const run = Bun.spawnSync(["git", "worktree", "add", "-q", "-b", "nested", nested], { cwd: repo, stderr: "pipe" })
    if (run.exitCode !== 0) throw Error(run.stderr.toString())
    const legacyStore = writeLegacy(join(nested, "app"), "started in a nested worktree", 2_000)
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(projectGoal(repo)).toMatchObject({ objective: "started in a nested worktree" })
    expect(existsSync(join(legacyStore, "ses_a.json.adopted"))).toBe(true)
    await current.dispose()
  })

  test("#given a goal an earlier release left under a build directory of an older worktree #when the session settles in another worktree #then that goal is adopted and continues", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const legacyStore = writeLegacy(join(first, "build", "app"), "started in a build directory", 2_000)
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(projectGoal(repo)).toMatchObject({ objective: "started in a build directory" })
    expect(existsSync(join(legacyStore, "ses_a.json.adopted"))).toBe(true)
    expect(current.fake.synthetic).toHaveLength(1)
    await current.dispose()
  })

  test("#given an OmO home whose .omo resolves to a plainly named directory inside a scanned worktree #when the session settles #then nothing under it is read or adopted", async () => {
    // given
    const { base, repo, first, second, project } = gitProject()
    const home = join(base, "home")
    const relocated = join(first, "omo-data")
    mkdirSync(home)
    mkdirSync(relocated)
    symlinkSync(relocated, join(home, ".omo"), "junction")
    const desktopStore = writeLegacy(join(relocated, "desktop", "project"), "desktop data", 2_000)
    const current = await host(second, project, home)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(existsSync(join(desktopStore, "ses_a.json"))).toBe(true)
    expect(existsSync(join(desktopStore, "ses_a.json.adopted"))).toBe(false)
    expect(projectGoal(repo)).toBeNull()
    expect(current.fake.synthetic).toHaveLength(0)
    await current.dispose()
  })

  // Windows cannot deny listing a directory with a mode, and root ignores the mode, so the never-opened proof runs on
  // POSIX as a regular user only.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "#given an OmO home relocated into a scanned worktree whose desktop directory cannot be listed #when the session settles #then the search never tries to open it",
    async () => {
      // given
      const { base, first, second, project } = gitProject()
      const home = join(base, "home")
      const relocated = join(first, "omo-data")
      const desktop = join(relocated, "desktop")
      mkdirSync(home)
      mkdirSync(desktop, { recursive: true })
      symlinkSync(relocated, join(home, ".omo"))
      chmodSync(desktop, 0o000)
      const warnings: string[] = []
      console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "))
      try {
        const current = await host(second, project, home)
        await workTurn(current.fake)

        // when
        await current.fake.idle("ses_a")

        // then
        expect(warnings.filter((line) => line.includes(desktop))).toEqual([])
        expect(current.fake.synthetic).toHaveLength(0)
        await current.dispose()
      } finally {
        chmodSync(desktop, 0o755)
      }
    },
  )

  test("#given an earlier root that is a project-local .omo directory #when a later root containing it is searched #then that .omo directory's own goal store is still found", async () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-omo-root-"))
    roots.push(base)
    const repo = join(base, "repo")
    const store = writeLegacy(join(repo, "pkg"), "stored beside the session's .omo root", 2_000)
    const omoRoot = join(repo, "pkg", ".omo")

    // when
    const found = await findGoalStores([omoRoot, repo], join(base, "home"), () => {})

    // then
    expect(found).toContain(store)
  })

  test.skipIf(process.platform === "win32")(
    "#given a home whose .omo is a link loop #when the home itself and an ordinary root are searched #then the home is skipped as reserved and the ordinary root fails on the loop",
    async () => {
      // given
      const base = mkdtempSync(join(tmpdir(), "v2-goal-home-loop-"))
      roots.push(base)
      const home = join(base, "home")
      const project = join(base, "project")
      mkdirSync(home)
      mkdirSync(project)
      symlinkSync(join(home, ".omo"), join(home, ".omo"))

      // when
      const atHome = await findGoalStores([home], home, () => {})
      const elsewhere = findGoalStores([project], home, () => {})

      // then
      expect(atHome).toEqual([])
      await expect(elsewhere).rejects.toMatchObject({ code: "ELOOP" })
    },
  )

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "#given a listed directory whose child cannot be resolved #when stores are searched #then the search fails instead of returning a partial set",
    async () => {
      // given
      const base = mkdtempSync(join(tmpdir(), "v2-goal-unresolved-"))
      roots.push(base)
      const outer = join(base, "outer")
      const locked = join(outer, "locked")
      writeLegacy(join(locked, "child"), "behind an unsearchable directory", 2_000)
      writeLegacy(join(outer, "sibling"), "in a readable sibling", 2_000)
      chmodSync(locked, 0o644)
      try {
        // when
        const search = findGoalStores([outer], join(base, "home"), () => {})

        // then
        await expect(search).rejects.toMatchObject({ code: "EACCES" })
      } finally {
        chmodSync(locked, 0o755)
      }
    },
  )

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "#given a later root nested under a directory the earlier root's walk cannot list #when stores are searched #then the nested root is still walked",
    async () => {
      // given
      const base = mkdtempSync(join(tmpdir(), "v2-goal-unread-"))
      roots.push(base)
      const outer = join(base, "outer")
      const locked = join(outer, "locked")
      const inner = join(locked, "inner")
      const store = writeLegacy(join(inner, "app"), "behind an unreadable directory", 2_000)
      chmodSync(locked, 0o311)
      try {
        // when
        const found = await findGoalStores([outer, inner], join(base, "home"), () => {})

        // then
        expect(found).toContain(store)
        const fromUnreadableRoot = await findGoalStores([locked, inner], join(base, "home"), () => {})
        expect(fromUnreadableRoot).toContain(store)
      } finally {
        chmodSync(locked, 0o755)
      }
    },
  )

  // A clear is dated by its file time in whole seconds, the unit of the engine's updatedAt.
  const writeCleared = (directory: string, atSeconds: number) => {
    const store = join(directory, ".omo", "goal")
    mkdirSync(store, { recursive: true })
    writeFileSync(join(store, "ses_a.json"), JSON.stringify({ version: 1, goal: null }))
    utimesSync(join(store, "ses_a.json"), atSeconds, atSeconds)
    return store
  }

  test("#given an older active goal in one worktree and a newer pre-upgrade clear in another #when the session settles #then the cleared goal is not brought back", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const legacyStore = writeLegacy(first, "cleared before the upgrade", 1_000)
    writeCleared(second, 2_000)
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(projectGoal(repo)).toBeNull()
    expect(existsSync(join(legacyStore, "ses_a.json"))).toBe(true)
    expect(current.fake.synthetic).toHaveLength(0)
    await current.dispose()
  })

  test("#given a project store cleared after an older worktree goal #when the session settles #then the worktree goal is not adopted", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    writeCleared(repo, 2_000)
    const legacyStore = writeLegacy(first, "older than the clear", 1_000)
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(projectGoal(repo)).toBeNull()
    expect(existsSync(join(legacyStore, "ses_a.json.adopted"))).toBe(false)
    expect(current.fake.synthetic).toHaveLength(0)
    await current.dispose()
  })

  test("#given an older active project goal and a newer pre-upgrade clear in a worktree #when the session settles #then the project goal is archived and cleared", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const projectStore = writeLegacy(repo, "superseded by a clear", 1_000)
    writeCleared(first, 2_000)
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(projectGoal(repo)).toBeNull()
    expect(readdirSync(join(projectStore, "superseded"))).toHaveLength(1)
    expect(existsSync(join(first, ".omo", "goal", "ses_a.json.adopted"))).toBe(true)
    expect(current.fake.synthetic).toHaveLength(0)
    await current.dispose()
  })

  test("#given an older clear in a worktree and a newer active project goal #when the session settles #then the project goal stays and continues", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    writeLegacy(repo, "newer than the clear", 2_000)
    writeCleared(first, 1_000)
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(projectGoal(repo)).toMatchObject({ objective: "newer than the clear", status: "active" })
    expect(current.fake.synthetic).toHaveLength(1)
    await current.dispose()
  })

  test("#given an active goal whose updatedAt the engine advanced past the wall clock and a clear written after it #when the session settles #then the later clear wins", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    const goalStore = writeLegacy(first, "updated rapidly before the clear", 1_000)
    const file = join(goalStore, "ses_a.json")
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    writeFileSync(file, JSON.stringify({ ...parsed, goal: { ...parsed.goal, updatedAt: 1_003 } }))
    utimesSync(file, 1_000, 1_000)
    writeCleared(second, 1_001)
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(projectGoal(repo)).toBeNull()
    expect(existsSync(join(goalStore, "ses_a.json.adopted"))).toBe(false)
    expect(current.fake.synthetic).toHaveLength(0)
    await current.dispose()
  })

  test("#given a clear and an active goal from the same second in two worktrees #when the session settles #then the clear wins", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    writeLegacy(first, "same second as the clear", 1_500)
    writeCleared(second, 1_500)
    const current = await host(second, project)
    await workTurn(current.fake)

    // when
    await current.fake.idle("ses_a")

    // then
    expect(projectGoal(repo)).toBeNull()
    expect(current.fake.synthetic).toHaveLength(0)
    await current.dispose()
  })

  test("#given a winning legacy clear whose publication stopped before the marker #when a restarted host settles #then the older goal elsewhere is still not adopted", async () => {
    // given
    const { repo, first, second, project } = gitProject()
    writeCleared(first, 2_000)
    const olderStore = writeLegacy(second, "older than the clear", 1_000)
    const before = await host(second, project)
    await workTurn(before.fake)
    await before.fake.idle("ses_a")
    await before.dispose()
    rmSync(join(repo, ".omo", "goal", "ses_a.reconciled"))
    const after = await host(second, project)
    await workTurn(after.fake)

    // when
    await after.fake.idle("ses_a")

    // then
    expect(projectGoal(repo)).toBeNull()
    expect(existsSync(join(olderStore, "ses_a.json.adopted"))).toBe(false)
    expect(after.fake.synthetic).toHaveLength(0)
    await after.dispose()
  })

  test("#given a project store moved into desktop data while candidates are read #when adoption reaches the lock #then it refuses and writes no lock there", async () => {
    // given
    const { base, repo, first } = gitProject()
    const home = join(base, "home")
    const desktop = join(home, ".omo", "desktop")
    mkdirSync(desktop, { recursive: true })
    const projectStore = join(repo, ".omo", "goal")
    mkdirSync(projectStore, { recursive: true })
    const legacyStore = writeLegacy(first, "read while the store moves", 2_000)
    const engine = await loadGoalEngine()
    const desktopDuringLock: string[][] = []
    const store: Parameters<typeof adoptLegacyGoal>[0] = {
      withGoalFileLock: (ref, fn) =>
        engine.store.withGoalFileLock(ref, async (held) => {
          desktopDuringLock.push(readdirSync(desktop))
          return fn(held)
        }),
      async readGoal(ref) {
        const goal = await engine.store.readGoal(ref)
        if (ref.baseDir === legacyStore && !lstatSync(projectStore).isSymbolicLink()) {
          rmSync(projectStore, { recursive: true })
          symlinkSync(desktop, projectStore, "junction")
        }
        return goal
      },
    }

    // when
    const attempt = adoptLegacyGoal(store, { baseDir: projectStore, threadId: "ses_a" }, [legacyStore], { home })

    // then
    expect(attempt).rejects.toThrow("inside the OmO home")
    await attempt.catch(() => undefined)
    expect(desktopDuringLock).toEqual([])
    expect(readdirSync(desktop)).toEqual([])
  })

  test("#given a git checkout inside the OmO home whose worktrees cannot be listed #when the model sets a goal #then git is never asked and the goal is stored in the temp bucket", async () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-reserved-git-"))
    roots.push(base)
    const home = join(base, "home")
    const project = { id: "prj_reserved", directory: join(home, ".omo", "checkout") }
    mkdirSync(join(project.directory, ".git"), { recursive: true })
    roots.push(dirname(goalStoreDir(project.directory, home)))
    const current = await host(project.directory, project, home)

    // when
    const created = await current.fake.call("create_goal", { objective: "kept out of the OmO home" }, "ses_a")

    // then
    expect(JSON.stringify(created)).toContain("kept out of the OmO home")
    expect(existsSync(join(project.directory, ".omo", "goal"))).toBe(false)
    await current.dispose()
  })

  test("#given a store ref whose directory now resolves into the OmO home #when adoption runs #then it refuses before taking the lock and the desktop data is unchanged", async () => {
    // given
    const { base, repo, first } = gitProject()
    const home = join(base, "home")
    const desktop = join(home, ".omo", "desktop")
    mkdirSync(desktop, { recursive: true })
    mkdirSync(join(repo, ".omo"), { recursive: true })
    symlinkSync(desktop, join(repo, ".omo", "goal"), "junction")
    writeLegacy(first, "must not land in the desktop", 2_000)
    const engine = await loadGoalEngine()

    // when
    const attempt = adoptLegacyGoal(
      engine.store,
      { baseDir: join(repo, ".omo", "goal"), threadId: "ses_a" },
      [join(first, ".omo", "goal")],
      { home },
    )

    // then
    expect(attempt).rejects.toThrow("inside the OmO home")
    await attempt.catch(() => undefined)
    expect(readdirSync(desktop)).toEqual([])
  })

  test("#given a project directory outside git #when the model sets and completes a goal #then the goal lives in that directory's store", async () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-plain-"))
    roots.push(base)
    const project = { id: "prj_plain", directory: join(base, "plain") }
    mkdirSync(project.directory)
    const current = await host(project.directory, project)

    // when
    await current.fake.call("create_goal", { objective: "plain directory goal" }, "ses_a")
    await current.fake.call("update_goal", { status: "complete" }, "ses_a")

    // then
    expect(projectGoal(project.directory)).toMatchObject({ objective: "plain directory goal", status: "complete" })
    await current.dispose()
  })

  test("#given a git project whose worktrees cannot be listed #when the model sets a new goal #then the goal tools refuse instead of creating a goal that would hide an unmigrated one", async () => {
    // given
    const base = mkdtempSync(join(tmpdir(), "v2-goal-badgit-"))
    roots.push(base)
    const project = { id: "prj_qa", directory: join(base, "broken-repo") }
    const location = join(base, "wt")
    for (const directory of [join(project.directory, ".git"), location]) mkdirSync(directory, { recursive: true })
    const current = await host(location, project)

    // when
    const attempt = current.fake.call("create_goal", { objective: "replace it" }, "ses_a")

    // then
    expect(attempt).rejects.toThrow("goal tools are paused")
    await attempt.catch(() => undefined)
    expect(projectGoal(project.directory)).toBeNull()
    await current.dispose()
  })
})
