import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createNodeGitExec, GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { runReflectionChild } from "./spawn-supervisor"
import { withRunTerminalGate } from "./run-terminal-gate"
import {
  claimRunTerminal,
  readRunTerminalClaim,
  recoverRetryPublication,
  runTerminalClaimPath,
} from "./run-terminal-claim"
import { existsSync } from "node:fs"
import { waitForRunSentinel } from "./run-sentinel"
import { remainingTestTime, useTestTimeout } from "../../../../../../test-support/test-deadline"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

describe("supervised child dispatch boundary", () => {
  test.each(["sandbox", "spawn", "terminal claim"] as const)(
    "#given a %s failure before the supervisor starts #when the child runs #then onDispatch never fires",
    async (failure) => {
      // given
      const runDir = await mkdtemp(join(tmpdir(), "supervisor-predispatch-"))
      roots.push(runDir)
      const exec = createNodeGitExec()
      let dispatched = 0

      // when
      const processes: {
        spawn: (command: string, args: string[], options: childProcess.SpawnOptions) => childProcess.ChildProcess
      } = childProcess
      const spawn =
        failure !== "sandbox"
          ? spyOn(processes, "spawn").mockImplementationOnce(() => {
              const child = new childProcess.ChildProcess()
              queueMicrotask(() => child.emit("error", new Error("spawn refused")))
              return child
            })
          : undefined
      try {
        const launch = () =>
          runReflectionChild(
            {
              runId: "run-1",
              kind: "reflection",
              trigger: "step-count",
              origin: "manual",
              attempt: 1,
              hardDeadlineAt: Date.now() + 10_000,
              category: "quick",
              conversationIds: ["conversation-a"],
              model: "fixture/model",
              command: process.execPath,
              args: [],
              cwd: runDir,
              env: {},
              detached: true,
              paths: {
                sessionDir: runDir,
                worktree: runDir,
                gitCommonDir: runDir,
                transcript: join(runDir, "transcript.jsonl"),
                persona: join(runDir, "persona.md"),
                prompt: join(runDir, "prompt.md"),
                commitMessage: join(runDir, "commit-message.txt"),
              },
              mergePolicy: "auto",
              worktree: {
                parent: new GitMemoryRepo({ dir: runDir, agentId: "agent-test", exec }),
                dir: runDir,
                branch: "reflection/run-1",
                baseSha: "base-sha",
                gitFilePath: join(runDir, ".git"),
                gitFileSnapshot: "gitdir: original\n",
                commonConfigPath: join(runDir, "config"),
                commonConfigSnapshot: null,
                exec,
              },
            },
            {
              onDispatch: () => {
                dispatched += 1
              },
              sandbox: async (args) => {
                if (failure === "sandbox") throw new Error("sandbox refused")
                return args
              },
            },
          )

        // then
        if (failure === "terminal claim") {
          const ledger = join(runDir, "ledger.json")
          await writeFile(ledger, "original")
          const run = await withRunTerminalGate(runDir, "run-1", async () => {
            const replacement = launch()
            await claimRunTerminal(runDir, { runId: "run-1", attempt: 1 }, "abandon")
            return { replacement }
          })
          await expect(run.replacement).rejects.toThrow("terminal claim refused")
          expect(await readFile(ledger, "utf8")).toBe("original")
          expect(spawn).not.toHaveBeenCalled()
        } else await expect(launch()).rejects.toThrow(`${failure} refused`)
        expect(dispatched).toBe(0)
      } finally {
        spawn?.mockRestore()
      }
    },
  )
})

describe("supervised child outcome authority", () => {
  test("retry recovery leaves a live publisher and a replacement generation alone", async () => {
    // given
    const runDir = await mkdtemp(join(tmpdir(), "supervisor-retry-"))
    roots.push(runDir)
    await writeFile(
      join(runDir, "ledger.json"),
      JSON.stringify({ runId: "run-1", attempt: 2, reservationGeneration: "original" }),
    )
    await writeFile(join(runDir, "outcome.json"), JSON.stringify({ version: 1, runId: "run-1", attempt: 1 }))
    const claim = await claimRunTerminal(runDir, { runId: "run-1", attempt: 1 }, "publish")

    // when
    await recoverRetryPublication(runDir, "run-1", 2, "original")
    expect(readRunTerminalClaim(runDir)).toEqual(claim)
    const stale = { ...claim, claimantPid: 2147483647 }
    await writeFile(runTerminalClaimPath(runDir), JSON.stringify(stale))
    await recoverRetryPublication(runDir, "run-1", 2, "replacement")

    // then
    expect(readRunTerminalClaim(runDir)).toEqual(stale)
  })

  test.each([1, 2])(
    "#given a matching durable outcome and a later supervisor failure #when attempt %i completes #then the outcome remains authoritative",
    async (attempt) => {
      // given
      const runDir = await mkdtemp(join(tmpdir(), "supervisor-outcome-authority-"))
      roots.push(runDir)
      const payloadDir = join(runDir, "payload")
      await mkdir(payloadDir)
      const exec = createNodeGitExec()
      let dispatched = 0
      if (attempt === 2) {
        await writeFile(
          join(runDir, "ledger.json"),
          JSON.stringify({ runId: "run-1", attempt, reservationGeneration: "original" }),
        )
        await writeFile(join(runDir, "outcome.json"), JSON.stringify({ version: 1, runId: "run-1", attempt: 1 }))
        await claimRunTerminal(runDir, { runId: "run-1", attempt: 1 }, "publish", {}, 2147483647)
      }

      // when
      const result = await runReflectionChild(
        {
          runId: "run-1",
          kind: "reflection",
          trigger: "step-count",
          origin: "manual",
          attempt,
          hardDeadlineAt: Date.now() + 10_000,
          category: "quick",
          conversationIds: ["conversation-a"],
          model: "fixture/model",
          command: process.execPath,
          args: [],
          cwd: runDir,
          env: {},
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
            branch: "reflection/run-1",
            baseSha: "base-sha",
            gitFilePath: join(runDir, ".git"),
            gitFileSnapshot: "gitdir: original\n",
            commonConfigPath: join(runDir, "config"),
            commonConfigSnapshot: null,
            exec,
          },
        },
        {
          supervisorPath: join(import.meta.dir, "__fixtures__", "supervisor-outcome-then-fail.ts"),
          reservationGeneration: "original",
          onDispatch: () => {
            dispatched += 1
          },
        },
      )

      // then
      expect(dispatched).toBe(1)
      expect(existsSync(runTerminalClaimPath(runDir))).toBe(false)
      expect(result).toMatchObject({ code: null, signal: "SIGTERM", timedOut: true })
    },
    30_000,
  )

  test("#given an outcome before launch cleanup and a supervisor failure #when the parent completes #then the incomplete outcome is rejected", async () => {
    // given
    const runDir = await mkdtemp(join(tmpdir(), "supervisor-incomplete-outcome-"))
    roots.push(runDir)
    const payloadDir = join(runDir, "payload")
    await mkdir(payloadDir)
    const exec = createNodeGitExec()

    // when
    const run = runReflectionChild(
      {
        runId: "run-incomplete",
        kind: "reflection",
        trigger: "step-count",
        origin: "manual",
        attempt: 1,
        hardDeadlineAt: Date.now() + 10_000,
        category: "quick",
        conversationIds: ["conversation-a"],
        model: "fixture/model",
        command: process.execPath,
        args: [],
        cwd: runDir,
        env: {},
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
          branch: "reflection/run-incomplete",
          baseSha: "base-sha",
          gitFilePath: join(runDir, ".git"),
          gitFileSnapshot: "gitdir: original\n",
          commonConfigPath: join(runDir, "config"),
          commonConfigSnapshot: null,
          exec,
        },
      },
      {
        supervisorPath: join(import.meta.dir, "__fixtures__", "supervisor-incomplete-outcome-then-fail.ts"),
      },
    )

    // then
    await expect(run).rejects.toThrow("memory run supervisor exited with 1")
  }, 30_000)

  test("#given a matching durable outcome while the supervisor stays alive #when the parent completes #then the outcome wins without waiting for close", async () => {
    useTestTimeout(5_000)
    // given
    const runDir = await mkdtemp(join(tmpdir(), "supervisor-outcome-linger-"))
    roots.push(runDir)
    const payloadDir = join(runDir, "payload")
    await mkdir(payloadDir)
    const exec = createNodeGitExec()

    // when
    const result = await runReflectionChild(
      {
        runId: "run-linger",
        kind: "reflection",
        trigger: "step-count",
        origin: "manual",
        attempt: 1,
        hardDeadlineAt: Date.now() + 10_000,
        category: "quick",
        conversationIds: ["conversation-a"],
        model: "fixture/model",
        command: process.execPath,
        args: [],
        cwd: runDir,
        env: {},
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
          branch: "reflection/run-linger",
          baseSha: "base-sha",
          gitFilePath: join(runDir, ".git"),
          gitFileSnapshot: "gitdir: original\n",
          commonConfigPath: join(runDir, "config"),
          commonConfigSnapshot: null,
          exec,
        },
      },
      {
        supervisorPath: join(import.meta.dir, "__fixtures__", "supervisor-outcome-then-linger.ts"),
      },
    )
    await writeFile(join(runDir, "release"), "")
    expect(await waitForRunSentinel(join(runDir, "released.json"), Date.now() + remainingTestTime(), Date.now)).toBe(
      "present",
    )

    // then
    expect(result).toMatchObject({ code: 0, signal: null, timedOut: false })
  }, 5_000)

  test("#given a supervisor that never publishes #when the parent deadline expires #then publication timeout is reported", async () => {
    // given
    const runDir = await mkdtemp(join(tmpdir(), "supervisor-no-outcome-"))
    roots.push(runDir)
    const payloadDir = join(runDir, "payload")
    await mkdir(payloadDir)
    const exec = createNodeGitExec()

    // when
    const run = runReflectionChild(
      {
        runId: "run-no-outcome",
        kind: "reflection",
        trigger: "step-count",
        origin: "manual",
        attempt: 1,
        hardDeadlineAt: Date.now() - 5_000,
        category: "quick",
        conversationIds: ["conversation-a"],
        model: "fixture/model",
        command: process.execPath,
        args: [],
        cwd: runDir,
        env: {},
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
          branch: "reflection/run-no-outcome",
          baseSha: "base-sha",
          gitFilePath: join(runDir, ".git"),
          gitFileSnapshot: "gitdir: original\n",
          commonConfigPath: join(runDir, "config"),
          commonConfigSnapshot: null,
          exec,
        },
      },
      {
        supervisorPath: join(import.meta.dir, "__fixtures__", "supervisor-never-publishes.ts"),
      },
    )

    // then
    try {
      await expect(run).rejects.toThrow("memory run supervisor did not publish an outcome before its deadline")
    } finally {
      await writeFile(join(runDir, "release"), "")
      expect(await waitForRunSentinel(join(runDir, "released.json"), Date.now() + 5_000, Date.now)).toBe("present")
    }
  }, 30_000)
})
