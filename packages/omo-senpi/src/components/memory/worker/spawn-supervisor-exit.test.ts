import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  acquireLock,
  createLockRecord,
  createNodeGitExec,
  getPidLiveness,
  GitMemoryRepo,
  receiptsLockPath,
  releaseLock,
} from "@oh-my-opencode/memory-core"
import * as memoryFs from "@oh-my-opencode/memory-core/fs"

import { probeUntil, readPidFileWhenWritten } from "./process-liveness.test-support"
import type { ReflectionSpawnArgs } from "./spawn-types"
import { runReflectionChild, SUPERVISOR_EXIT_PREFIX } from "./spawn-supervisor"
import { remainingTestTime } from "../../../../../../test-support/test-deadline"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

function spawnArgsIn(runDir: string, env: NodeJS.ProcessEnv = {}): ReflectionSpawnArgs {
  const payloadDir = join(runDir, "payload")
  const exec = createNodeGitExec()
  return {
    runId: "run-early-exit",
    kind: "reflection",
    trigger: "step-count",
    origin: "manual",
    attempt: 1,
    hardDeadlineAt: Date.now() - 20_000,
    category: "quick",
    conversationIds: ["conversation-a"],
    model: "fixture/model",
    command: process.execPath,
    args: [],
    cwd: runDir,
    env,
    detached: true,
    paths: {
      sessionDir: runDir,
      worktree: runDir,
      gitCommonDir: runDir,
      transcript: join(payloadDir, "transcript.jsonl"),
      persona: join(payloadDir, "persona.md"),
      prompt: join(payloadDir, "prompt.md"),
      commitMessage: join(payloadDir, "commit-message.txt"),
    },
    mergePolicy: "auto",
    worktree: {
      parent: new GitMemoryRepo({ dir: runDir, agentId: "agent-test", exec }),
      dir: runDir,
      branch: "reflection/run-early-exit",
      baseSha: "base-sha",
      gitFilePath: join(runDir, ".git"),
      gitFileSnapshot: "gitdir: original\n",
      commonConfigPath: join(runDir, "config"),
      commonConfigSnapshot: null,
      exec,
    },
  }
}

const exitingSupervisor = join(import.meta.dir, "__fixtures__", "supervisor-exits-unpublished.ts")

describe("supervised child exit subscription", () => {
  test("#given a supervisor that exits while the launch receipt is still being written #when the parent completes #then the exit is reported", async () => {
    // given
    const runDir = await mkdtemp(join(tmpdir(), "supervisor-early-exit-"))
    roots.push(runDir)
    const receiptsDir = join(runDir, "runtime")
    const receiptsLock = receiptsLockPath(join(receiptsDir, "locks"))
    await mkdir(join(receiptsDir, "locks"), { recursive: true })
    // The launch receipt is written under this lock, so holding it keeps the parent inside that write.
    const held = await createLockRecord("receipts")
    await acquireLock(receiptsLock, held)

    // when
    const run = runReflectionChild(spawnArgsIn(runDir), { supervisorPath: exitingSupervisor, receiptsDir })
    const settled = run.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    const supervisorPid = await readPidFileWhenWritten(join(runDir, "supervisor.pid"), remainingTestTime())
    const exited = await probeUntil(() => getPidLiveness(supervisorPid) === "dead", remainingTestTime())
    await releaseLock(receiptsLock, held)

    // then
    expect(exited).toBe(true)
    expect(await settled).toBe(`${SUPERVISOR_EXIT_PREFIX} 3`)
  })

  test("#given a supervisor that fails with a secret in its error output #when the parent reports the exit #then the cause is short and masked and the kept output is bounded", async () => {
    // given
    const runDir = await mkdtemp(join(tmpdir(), "supervisor-error-output-"))
    roots.push(runDir)
    const token = `ghp_${"a1B2c3D4".repeat(5).slice(0, 36)}`
    const output = `${"filler line of supervisor output\n".repeat(2_000)}TypeError: cannot admit with ${token}\n    at admit (supervisor.ts:1:1)\n`

    // when
    const spawnArgs = {
      ...spawnArgsIn(runDir, { SUPERVISOR_FIXTURE_STDERR: output }),
      hardDeadlineAt: Date.now() + 60_000,
    }
    const failure = await runReflectionChild(spawnArgs, {
      supervisorPath: exitingSupervisor,
    }).then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )

    // then
    expect(failure.startsWith(`${SUPERVISOR_EXIT_PREFIX} 3: TypeError: cannot admit with `)).toBe(true)
    expect(failure).not.toContain(token)
    expect((await stat(join(runDir, "supervisor-stderr.log"))).size).toBeLessThanOrEqual(16 * 1024)
  })

  test("#given a launch that spawn refuses outright #when it throws #then the parent closes its error output handle", async () => {
    // given
    const runDir = await mkdtemp(join(tmpdir(), "supervisor-spawn-throws-"))
    roots.push(runDir)
    const opened = spyOn(memoryFs, "openSync")
    const closed = spyOn(memoryFs, "closeSync")
    try {
      // when
      await expect(
        runReflectionChild(spawnArgsIn(runDir, { SUPERVISOR_FIXTURE_NUL: "a\u0000b" }), {
          supervisorPath: exitingSupervisor,
        }),
      ).rejects.toThrow()

      // then
      const call = opened.mock.calls.findIndex(([path]) => String(path).endsWith("supervisor-stderr.log"))
      expect(call).toBeGreaterThanOrEqual(0)
      expect(closed).toHaveBeenCalledWith(opened.mock.results[call]?.value)
    } finally {
      opened.mockRestore()
      closed.mockRestore()
    }
  })
})
