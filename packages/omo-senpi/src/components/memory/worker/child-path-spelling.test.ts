import { afterEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { openChildSession } from "./child-session.test-support"
import { CHILD_WRITE_CONFINEMENT_FILENAME, GIT_OWN_NAME, writeChildWriteConfinement } from "./child-write-confinement"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function guardedRun(prepare: (root: string) => void = () => {}, platform?: NodeJS.Platform) {
  const root = mkdtempSync(join(tmpdir(), "omo-child-paths-"))
  roots.push(root)
  prepare(root)
  const at = (...parts: string[]) => join(root, ...parts)
  for (const directory of ["memory/notes", "run"]) mkdirSync(at(directory), { recursive: true })
  writeFileSync(at("memory/notes/a.md"), "marker\n")
  const guard = at("run", CHILD_WRITE_CONFINEMENT_FILENAME)
  await writeChildWriteConfinement(guard, {
    memoryDir: at("memory"),
    inputs: [],
    commitMessage: at("run", "commit-message.txt"),
    baseSha: "0".repeat(40),
    kind: "reflection",
    platform,
  })
  return { at, guard }
}

const HOST = "omo-unc-probe"
const UNC = `\\\\${HOST}.invalid\\share\\x.md`
const patch = (body: string) => ({ input: `*** Begin Patch\n${body}\n*** End Patch` })

function everyPathTool(path: string): [string, Record<string, unknown>][] {
  return [
    ["read", { path }],
    ["grep", { pattern: "marker", path }],
    ["find", { pattern: "*", path }],
    ["ls", { path }],
    ["write", { path, content: "x\n" }],
    ["edit", { path, edits: [{ oldText: "marker", newText: "x" }] }],
    ["apply_patch", patch(`*** Add File: ${path}\n+x`)],
    ["apply_patch", patch(`*** Update File: ${path}\n@@\n-marker\n+x`)],
    ["apply_patch", patch(`*** Delete File: ${path}`)],
    ["apply_patch", patch(`*** Update File: notes/a.md\n*** Move to: ${path}\n@@\n-marker\n+x`)],
    ["revert_file", { path }],
    ["delete_file", { path }],
    ["read_line", { path, line: 1 }],
  ]
}

test("#given a path on another machine #when any tool is given it #then it is refused before anything asks that machine", async () => {
  const { at, guard } = await guardedRun(undefined, "win32")
  const calls = [
    ...everyPathTool(UNC),
    ...everyPathTool(`//${HOST}.invalid/share/x.md`),
    ...[
      `"${UNC}"`,
      `@${UNC}`,
      `file://${HOST}.invalid/share/x.md`,
      `\\\\?\\UNC\\${HOST}.invalid\\share\\x.md`,
      `\\\\.\\${HOST}\\x.md`,
    ].map((path): [string, Record<string, unknown>] => ["read", { path }]),
    ["grep", { pattern: "marker", path: ["notes", UNC] }],
    ["find", { pattern: `//${HOST}.invalid/share/*` }],
  ]

  const probe = Bun.spawn(
    [
      "node",
      join(import.meta.dir, "child-disk-spy.test-support.mjs"),
      guard,
      at("memory"),
      at("agent"),
      HOST,
      JSON.stringify(calls),
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(probe.stdout).text(),
    new Response(probe.stderr).text(),
    probe.exited,
  ])
  expect([code, stderr]).toEqual([0, expect.any(String)])
  const results = JSON.parse(stdout.trim().split("\n").at(-1) ?? "[]") as {
    call: string
    answer: string
    disk: string[]
  }[]

  expect(results).toHaveLength(calls.length)
  expect(results.filter((result) => result.disk.length > 0 || !result.answer.startsWith("refused:"))).toEqual([])
})

test("#given a spelling Windows reads as something else #when a tool on Windows is given it #then it is refused and nothing changes", async () => {
  const { at, guard } = await guardedRun(undefined, "win32")
  const spellings = ["C:notes/a.md", "notes/a.md:stream", "notes./a.md", "notes /a.md", "notes/a.md.", "notes/a.md "]
  const calls = spellings.flatMap((path) => everyPathTool(path))
  const session = await openChildSession({
    cwd: at("memory"),
    agentDir: at("agent"),
    guard,
    tools: [...new Set(calls.map(([tool]) => tool))],
  })
  const accepted: string[] = []
  try {
    for (const [tool, params] of calls) {
      // apply_patch trims its header lines, so a trailing space never reaches a tool through one.
      if (tool === "apply_patch" && JSON.stringify(params).includes("a.md \\n")) continue
      const answer = await session.answer(tool, params)
      if (!answer.includes("is not a path this run accepts"))
        accepted.push(`${tool} ${JSON.stringify(params)} ${answer}`)
    }
  } finally {
    await session.close()
  }

  expect(accepted).toEqual([])
  expect(readFileSync(at("memory/notes/a.md"), "utf8")).toBe("marker\n")
})

const LEGAL_ELSEWHERE = ["notes/Design: Notes.md", "notes/v1./summary.md", "notes /a.md", "C:notes.md", "notes/a.md."]

test("#given a name only Windows reads as something else #when a tool elsewhere is given it #then its spelling is accepted", async () => {
  const { at, guard } = await guardedRun(undefined, "linux")
  const session = await openChildSession({ cwd: at("memory"), agentDir: at("agent"), guard, tools: ["read"] })
  try {
    for (const path of [...LEGAL_ELSEWHERE, "\\notes\\a.md"]) {
      expect(await session.answer("read", { path })).not.toContain("is not a path this run accepts")
    }
    expect(await session.answer("read", { path: `//${HOST}.invalid/share/x.md` })).toContain("network or device path")
  } finally {
    await session.close()
  }
})

test.skipIf(process.platform === "win32")(
  "#given a note with a colon and a folder ending in a dot #when the child writes and reads them #then the files hold its text",
  async () => {
    const { at, guard } = await guardedRun()
    const session = await openChildSession({
      cwd: at("memory"),
      agentDir: at("agent"),
      guard,
      tools: ["read", "write"],
    })
    try {
      for (const path of ["notes/Design: Notes.md", "notes/v1./summary.md"]) {
        await session.answer("write", { path, content: "kept text\n" })
        expect(readFileSync(at("memory", path), "utf8")).toBe("kept text\n")
        expect(await session.answer("read", { path })).toContain("kept text")
      }
    } finally {
      await session.close()
    }
  },
)

test("#given a name git keeps for itself at any depth #when a tool is given it #then it is refused and nothing changes", async () => {
  const { at, guard } = await guardedRun((root) => {
    mkdirSync(join(root, "memory", "notes", ".git"), { recursive: true })
    writeFileSync(join(root, "memory", "notes", ".git", "config"), "marker\n")
  })
  const names = [
    ".gitattributes",
    "notes/.GitIgnore",
    "notes/.git/config",
    "notes/GIT~1/config",
    "notes/gitatt~1",
    "GI7EBA~1",
  ]
  const calls = names.flatMap((path) => everyPathTool(path))
  const session = await openChildSession({
    cwd: at("memory"),
    agentDir: at("agent"),
    guard,
    tools: [...new Set(calls.map(([tool]) => tool))],
  })
  const accepted: string[] = []
  try {
    for (const [tool, params] of calls) {
      const answer = await session.answer(tool, params)
      if (!/^refused:|outside this run/.test(answer)) accepted.push(`${tool} ${JSON.stringify(params)} ${answer}`)
    }
  } finally {
    await session.close()
  }

  expect(accepted).toEqual([])
  expect(readFileSync(at("memory/notes/.git/config"), "utf8")).toBe("marker\n")
  expect(existsSync(at("memory/.gitattributes"))).toBe(false)
})

test("#given a name that only starts like git's own #when the child writes and reads it #then the file holds its text", async () => {
  const { at, guard } = await guardedRun()
  const session = await openChildSession({ cwd: at("memory"), agentDir: at("agent"), guard, tools: ["read", "write"] })
  try {
    for (const path of ["skills/triage/.github/review-template.md", "notes/.gitkeep.md", "notes/gitfoo~1.md"]) {
      expect(await session.answer("write", { path, content: "kept text\n" })).not.toStartWith("refused:")
      expect(await session.answer("read", { path })).toContain("kept text")
    }
  } finally {
    await session.close()
  }
})

test("#given every way git reads one of its control names #when a name is matched #then only those count", () => {
  const own = [
    ".GIT",
    ".git. ",
    ".g\u200cit",
    ".Gitattributes\ufeff",
    ".gitmodules::$DATA",
    ".gitignore .",
    "git~1",
    "GITATT~1",
    "gitmod~2",
    "GI250A~1",
    "gi7d29~1",
  ]
  const ordinary = [".github", ".gitkeep", ".gitlab-ci.yml", ".gitignore.md", "git.md", "gitfoo~1", "GIT~1.md"]

  expect(own.filter((name) => !GIT_OWN_NAME.test(name))).toEqual([])
  expect(ordinary.filter((name) => GIT_OWN_NAME.test(name))).toEqual([])
})

/** Makes `root` tell `memory` from `MEMORY`; false where this file system cannot. */
function caseSensitive(root: string): boolean {
  if (process.platform === "win32") {
    try {
      execFileSync("fsutil", ["file", "setCaseSensitiveInfo", root, "enable"], { stdio: "ignore" })
    } catch {
      return false
    }
  }
  mkdirSync(join(root, "probe"))
  return !existsSync(join(root, "PROBE"))
}

const probe = mkdtempSync(join(tmpdir(), "omo-case-"))
const canTellCase = caseSensitive(probe)
rmSync(probe, { recursive: true, force: true })

test.skipIf(!canTellCase)(
  "#given a folder that differs from the worktree only by case #when the child writes or reads there #then it is outside",
  async () => {
    const { at, guard } = await guardedRun((root) => {
      caseSensitive(root)
      mkdirSync(join(root, "MEMORY"))
      writeFileSync(join(root, "MEMORY", "other.md"), "not yours\n")
    })
    const session = await openChildSession({
      cwd: at("memory"),
      agentDir: at("agent"),
      guard,
      tools: ["read", "write"],
    })
    try {
      expect(await session.answer("read", { path: at("MEMORY", "other.md") })).toContain("Reads outside this run")
      expect(await session.answer("write", { path: at("MEMORY", "new.md"), content: "x\n" })).toContain(
        "Writes outside this run",
      )
    } finally {
      await session.close()
    }
    expect(existsSync(at("MEMORY", "new.md"))).toBe(false)
  },
)
