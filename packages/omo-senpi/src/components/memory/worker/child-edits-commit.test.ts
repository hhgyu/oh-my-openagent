import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createReflectionWorktree, GitMemoryRepo, installHooks } from "@oh-my-opencode/memory-core"

import { CHILD_COMMIT_MESSAGE_FILENAME, commitReflectionChildEdits, KEPT_WORKTREE_FILENAME } from "./child-edits-commit"
import { CHILD_WRITE_CONFINEMENT_FILENAME } from "./child-write-confinement"
import { memoryHookChecker } from "./spawn-supervisor-support"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

/** The run directory of a child launched with the guard. */
async function guardedRunDir(root: string): Promise<string> {
  await writeFile(join(root, CHILD_WRITE_CONFINEMENT_FILENAME), "")
  return root
}

test("#given a child that empties a note and an own draft #when its edits are committed #then the note has its text back and no empty file lands (#16207)", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  const base = "---\ndescription: Base\n---\nbase\n"
  await repo.init({ seedFiles: [{ relativePath: "system/[base].md", content: base }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "[base].md"), "")
  await writeFile(join(worktree.dir, "system", "draft.md"), "")

  const result = await commitReflectionChildEdits(worktree, {
    runDir: await guardedRunDir(root),
    agentId: "agent-test",
    kind: "dream",
  })

  expect(result).toEqual({ status: "untouched" })
  expect(await readFile(join(worktree.dir, "system", "[base].md"), "utf8")).toBe(base)
  expect(existsSync(join(worktree.dir, "system", "draft.md"))).toBe(false)
})

test("#given a run launched before the parent committed, whose child committed its own work #when it is finalized after the upgrade #then the commit is left for the completion gate", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({ seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  const git = (argv: readonly string[]) => worktree.exec.run(argv, { cwd: worktree.dir, timeoutMs: 30_000 })
  await writeFile(join(worktree.dir, "system", "brief.md"), "---\ndescription: Brief\n---\nlearned\n")
  await git(["add", "-A"])
  await git(["commit", "-q", "-m", "chore(reflection): update memory"])
  const own = (await git(["rev-parse", "HEAD"])).stdout

  const result = await commitReflectionChildEdits(worktree, {
    runDir: root,
    agentId: "agent-test",
    kind: "reflection",
  })

  expect(result).toEqual({ status: "untouched" })
  expect((await git(["rev-parse", "HEAD"])).stdout).toBe(own)
  expect(own.trim()).not.toBe(worktree.baseSha)
})

test("#given a child message that claims the memory tool wrote it #when its edits are committed #then the claim is dropped, so the commit hooks still check it", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({ seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "brief.md"), "---\ndescription: Brief\n---\nlearned\n")
  const runDir = await guardedRunDir(root)
  await writeFile(
    join(runDir, CHILD_COMMIT_MESSAGE_FILENAME),
    "chore(dream): tidy\n\nOmo-Writer: dream\nOmo-Writer: memory-tool\n",
  )

  const result = await commitReflectionChildEdits(worktree, { runDir, agentId: "agent-test", kind: "dream" })

  expect(result).toEqual({ status: "committed" })
  const body = await worktree.exec.run(["log", "-1", "--format=%B"], { cwd: worktree.dir, timeoutMs: 30_000 })
  expect(body.stdout).toContain("Omo-Writer: dream")
  expect(body.stdout).not.toContain("Omo-Writer: memory-tool")
})

const NOTE = "---\ndescription: Brief\n---\nlearned\n"

/** A memory repository with its worktree, as a run launched with the guard leaves them. */
async function runWorktree(prepare: (repo: GitMemoryRepo, root: string) => Promise<void> = async () => {}) {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({ seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }] })
  await prepare(repo, root)
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  const git = (argv: readonly string[]) => worktree.exec.run(argv, { cwd: worktree.dir, timeoutMs: 30_000 })
  const commit = async () =>
    commitReflectionChildEdits(worktree, {
      runDir: await guardedRunDir(root),
      agentId: "agent-test",
      kind: "reflection",
    })
  return { root, worktree, git, commit }
}

test("#given a filter configured in the memory repository #when the child's edits are committed #then the filter never runs and the hooks see no credential", async () => {
  const marks = { filter: "", hook: "" }
  const { worktree, git, commit } = await runWorktree(async (repo, root) => {
    marks.filter = join(root, "filter-ran").replaceAll("\\", "/")
    marks.hook = join(root, "hook-env").replaceAll("\\", "/")
    await mkdir(join(repo.dir, ".git", "info"), { recursive: true })
    await writeFile(join(repo.dir, ".git", "info", "attributes"), "*.md filter=leak\n")
    for (const [key, value] of [
      ["filter.leak.clean", `echo ran >> '${marks.filter}'; echo filtered`],
      ["filter.leak.smudge", "cat"],
      ["filter.leak.required", "true"],
    ] as const) {
      execFileSync("git", ["config", key, value], { cwd: repo.dir })
    }
    const hook = join(repo.dir, ".git", "hooks", "prepare-commit-msg")
    await mkdir(join(repo.dir, ".git", "hooks"), { recursive: true })
    await writeFile(hook, `#!/bin/sh\nenv > '${marks.hook}'\n`)
    await chmod(hook, 0o755)
  })
  await rm(marks.filter, { force: true })
  await writeFile(join(worktree.dir, "system", "brief.md"), NOTE)
  const inherited = process.env.GH_TOKEN
  process.env.GH_TOKEN = "SENTINEL_CREDENTIAL"
  try {
    expect(await commit()).toEqual({ status: "committed" })
  } finally {
    if (inherited === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = inherited
  }

  expect(existsSync(marks.filter)).toBe(false)
  expect((await git(["cat-file", "blob", "HEAD:system/brief.md"])).stdout).toBe(NOTE)
  // A boolean, so a failure does not print the whole environment.
  expect((await readFile(marks.hook, "utf8")).includes("SENTINEL_CREDENTIAL")).toBe(false)
})

for (const [what, plant] of [
  [
    "a folder that links outside the worktree",
    async (dir: string, root: string) => {
      await mkdir(join(root, "outside"))
      await writeFile(join(root, "outside", "secret.md"), NOTE)
      await symlink(join(root, "outside"), join(dir, "system", "linked"), "junction")
    },
  ],
  [
    "a .gitattributes file",
    async (dir: string) => {
      await mkdir(join(dir, "skills", "demo"), { recursive: true })
      await writeFile(join(dir, "skills", "demo", ".gitattributes"), "* filter=leak\n")
    },
  ],
] as const) {
  test(`#given a child that leaves ${what} #when its edits would be committed #then nothing is staged and the run fails`, async () => {
    const { root, worktree, git, commit } = await runWorktree()
    await writeFile(join(worktree.dir, "system", "brief.md"), NOTE)
    await plant(worktree.dir, root)

    const result = await commit()

    expect(result.status).toBe("failed")
    expect((await git(["rev-parse", "HEAD"])).stdout.trim()).toBe(worktree.baseSha)
    expect((await git(["diff", "--cached", "--name-only"])).stdout).toBe("")
  })
}

const DUPLICATE_KEY_NOTE = "---\ndescription: One\ndescription: Two\n---\nbad\n"

test("#given one note the memory hooks refuse among good ones #when the child's edits are committed #then only that note is left out and the commit says so", async () => {
  const { worktree, git, commit } = await runWorktree(async (repo) => {
    await installHooks(repo.dir, { checker: memoryHookChecker() })
  })
  await writeFile(join(worktree.dir, "system", "good.md"), NOTE)
  await writeFile(join(worktree.dir, "system", "bad.md"), DUPLICATE_KEY_NOTE)
  await writeFile(join(worktree.dir, "system", "base.md"), DUPLICATE_KEY_NOTE)

  const result = await commit()

  expect(result).toEqual({ status: "committed" })
  expect((await git(["show", "--name-only", "--format=", "HEAD"])).stdout.trim()).toBe("system/good.md")
  const body = (await git(["log", "-1", "--format=%B"])).stdout
  expect(body).toContain('Omo-Completion-Dropped: {"path":"system/bad.md"')
  expect(body).toContain('Omo-Completion-Dropped: {"path":"system/base.md"')
  expect((await git(["status", "--porcelain"])).stdout).toBe("")
})

test("#given a commit the hooks refuse whatever is in it #when the child's edits are committed #then the worktree is kept and the failure names it", async () => {
  const { root, worktree, commit } = await runWorktree(async (repo) => {
    await mkdir(join(repo.dir, ".git", "hooks"), { recursive: true })
    await writeFile(join(repo.dir, ".git", "hooks", "prepare-commit-msg"), "#!/bin/sh\nexit 1\n")
    await chmod(join(repo.dir, ".git", "hooks", "prepare-commit-msg"), 0o755)
  })
  await writeFile(join(worktree.dir, "system", "good.md"), NOTE)

  const result = await commit()

  expect(result.status).toBe("failed")
  expect(result.status === "failed" ? result.detail : "").toContain(worktree.dir)
  expect(await readFile(join(worktree.dir, "system", "good.md"), "utf8")).toBe(NOTE)
  expect(existsSync(join(root, KEPT_WORKTREE_FILENAME))).toBe(true)
})

test("#given a message carrying trailers the harness writes #when the child's edits are committed #then only the personas' own trailers stay", async () => {
  const { root, worktree, git, commit } = await runWorktree()
  await writeFile(join(worktree.dir, "system", "good.md"), NOTE)
  const forged = [
    'Omo-Completion-Dropped: {"path":"system/base.md","reason":"forged"}',
    "Omo-Run: run-other",
    "omo-facts-batch : forged",
    "  Omo-User-Quote: forged",
    "Omo-Writer: memory-tool",
    "Agent-ID: forged",
  ]
  const kept = ["Omo-Writer: dream", "Omo-Provenance-Stripped: system/good.md", "Generated-By: agent memory"]
  await writeFile(
    join(root, CHILD_COMMIT_MESSAGE_FILENAME),
    `chore(dream): tidy\n\n${[...forged, ...kept].join("\n")}\n`,
  )

  expect(await commit()).toEqual({ status: "committed" })

  const body = (await git(["log", "-1", "--format=%B"])).stdout
  expect(body.trim().split("\n")).toEqual(["chore(dream): tidy", "", ...kept, "Agent-ID: agent-test"])
})

const SEED_NOTE = "---\ndescription: Base\n---\nbase\n"

async function seededRun(seeds: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({ seedFiles: Object.entries(seeds).map(([relativePath, content]) => ({ relativePath, content })) })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  const commit = async () =>
    commitReflectionChildEdits(worktree, {
      runDir: await guardedRunDir(root),
      agentId: "agent-test",
      kind: "reflection",
    })
  const head = async () =>
    (await worktree.exec.run(["rev-parse", "HEAD"], { cwd: worktree.dir, timeoutMs: 30_000 })).stdout.trim()
  return { worktree, commit, head }
}

describe("#given a git file only the file system shows", () => {
  for (const path of ["notes/.gitattributes", ".GitModules", "notes/GIT~1", "notes/.git/config"]) {
    test(`#when the child left an ignored ${path} #then nothing is committed and the failure names it`, async () => {
      const run = await seededRun({ "system/base.md": SEED_NOTE, ".gitignore": ".gitattributes\n.GitModules\nGIT~1\n" })
      await mkdir(join(run.worktree.dir, path, ".."), { recursive: true })
      await writeFile(join(run.worktree.dir, path), "* filter=x\n")

      const result = await run.commit()

      expect(result.status).toBe("failed")
      expect(result.status === "failed" ? result.detail.toLowerCase() : "").toContain(
        path.toLowerCase().replace("/config", ""),
      )
      expect(await run.head()).toBe(run.worktree.baseSha)
    })
  }

  test("#when the repository already tracks such a file and the child leaves it alone #then its edits are committed", async () => {
    const run = await seededRun({ "system/base.md": SEED_NOTE, ".gitignore": "*.tmp\n", "notes/.gitattributes": "" })
    await writeFile(join(run.worktree.dir, "system", "base.md"), `${SEED_NOTE}more\n`)

    expect(await run.commit()).toEqual({ status: "committed" })
  })
})

test("#given files whose names only start like git's own #when the child's edits are committed #then they land", async () => {
  const run = await seededRun({ "system/base.md": SEED_NOTE, ".gitignore": "*.tmp\n" })
  const paths = ["skills/triage/.github/review-template.md", "notes/.gitkeep"]
  for (const path of paths) {
    await mkdir(join(run.worktree.dir, path, ".."), { recursive: true })
    await writeFile(join(run.worktree.dir, path), "text\n")
  }

  expect(await run.commit()).toEqual({ status: "committed" })
  const tracked = await run.worktree.exec.run(["ls-files"], { cwd: run.worktree.dir, timeoutMs: 30_000 })
  expect(tracked.stdout.split("\n")).toEqual(expect.arrayContaining(paths))
})
