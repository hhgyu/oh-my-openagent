import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import { GitAbortedError } from "./errors"
import { createNodeGitExec } from "./exec"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "git-exec-abort-tree-"))
  tempDirs.push(dir)
  const init = await createNodeGitExec().run(["init", "-q"], { cwd: dir, timeoutMs: 30_000 })
  expect(init.code).toBe(0)
  return dir
}

async function waitFor(condition: () => boolean, budgetMs: number): Promise<void> {
  const deadline = Date.now() + budgetMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function processState(pid: number): string {
  const state = spawnSync("sh", ["-c", 'command -p ps -o stat= -p "$1"', "ps", String(pid)], { encoding: "utf8" })
  if (state.error !== undefined) throw state.error
  const output = state.stdout.trim()
  const diagnostic = state.stderr.trim()
  if (state.status === 0 && output !== "") return output
  if (state.status === 1 && output === "" && diagnostic === "") return ""
  throw new Error(
    `ps failed for Git helper ${pid}: ${state.signal ?? state.status}${diagnostic ? `: ${diagnostic}` : ""}`,
  )
}

describe("git child abort", () => {
  test("#given a git whose own child still works in the repository #when the call is aborted #then it settles only after nothing holds the repository", async () => {
    // given
    const dir = await initRepo()
    const controller = new AbortController()
    const started = join(dir, "started.txt")
    const failedSample = join(dir, "ps.failed")
    const windows = process.platform === "win32"
    const exec = createNodeGitExec()
    let env: NodeJS.ProcessEnv | undefined
    if (!windows) {
      const seed = await exec.run(
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "--allow-empty",
          "-q",
          "-m",
          "seed",
        ],
        { cwd: dir, timeoutMs: 30_000 },
      )
      expect(seed.code).toBe(0)
      const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
      await writeFile(
        join(dir, "git"),
        `#!/bin/sh
if [ "$1" = pack-objects ]; then
  trap '' TERM
  printf '%s\\n' "$$" > "$OMO_TEST_GIT_HELPER_PID"
  exec sleep 60 >/dev/null 2>&1
fi
exec "$OMO_TEST_REAL_GIT" "$@"
`,
        { mode: 0o700 },
      )
      await writeFile(
        join(dir, "ps"),
        `#!/bin/sh
if [ ! -e "\${0%/*}/ps.failed" ]; then
  : > "\${0%/*}/ps.failed"
  exit 1
fi
command -p ps "$@"
`,
        { mode: 0o700 },
      )
      env = { ...process.env, GIT_EXEC_PATH: dir, OMO_TEST_GIT_HELPER_PID: started, OMO_TEST_REAL_GIT: git }
    }
    const run = exec.run(
      windows
        ? ["-c", "alias.omo-hold=!echo started > started.txt; exec sleep 60", "omo-hold"]
        : ["maintenance", "run", "--task=loose-objects", "--quiet"],
      {
        cwd: dir,
        timeoutMs: 120_000,
        signal: controller.signal,
        ...(env === undefined ? {} : { env, killGraceMs: 500 }),
      },
    )
    const settled = run.then(
      () => undefined,
      (error: unknown) => error,
    )
    const originalPath = process.env.PATH
    let helperPid: number | undefined
    try {
      await waitFor(() => existsSync(started) && readFileSync(started, "utf8").endsWith("\n"), 30_000)
      if (!windows) {
        const pid = Number(readFileSync(started, "utf8").trim())
        if (!Number.isInteger(pid) || pid < 2) throw new Error("invalid Git helper PID")
        helperPid = pid
        expect(processState(helperPid)).not.toMatch(/^(?:$|Z)/u)
        process.env.PATH = [dir, originalPath].filter(Boolean).join(delimiter)
      }

      // when
      controller.abort()
      const error = await settled

      // then
      expect(error).toBeInstanceOf(GitAbortedError)
      if (helperPid !== undefined) {
        expect(processState(helperPid)).toMatch(/^(?:$|Z)/u)
        helperPid = undefined
        expect(existsSync(failedSample)).toBe(true)
      }
      expect(() => rmSync(dir, { recursive: true, force: true })).not.toThrow()
    } finally {
      controller.abort()
      await settled
      if (!windows) {
        if (originalPath === undefined) delete process.env.PATH
        else process.env.PATH = originalPath
        if (helperPid !== undefined && !/^(?:$|Z)/u.test(processState(helperPid))) process.kill(helperPid, "SIGKILL")
      }
    }
  })
})
