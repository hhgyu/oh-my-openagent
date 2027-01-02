import { afterEach, describe, expect, test, spyOn } from "bun:test"
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

import { buildCompletionDetails, completionMessageLines } from "../completion"
import type { DagNodeId, DagRunId } from "../dag/types"
import { createIsolationRuntime } from "../isolation"
import type { RunnerOutcome } from "../runners/in-process/child-handle"
import { createTaskRecordStore } from "../store"
import { taskEventLogPath } from "../store/event-log"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"
import { recordDetails } from "../tools/task/result-details"
import {
  WritingRunner,
  cleanupIsolationProjects,
  isolatedSpec,
  isolationSettings,
  makeIsolationManager,
  tempGitRepo,
} from "./__fixtures__/isolation-fakes"
import type { ManagedStartSpec } from "./types"
import { flush } from "./__fixtures__/manager-fakes"

afterEach(cleanupIsolationProjects)

async function startAndSettle(manager: ReturnType<typeof makeIsolationManager>["manager"], spec = isolatedSpec()) {
  const started = await manager.start(spec)
  expect(started.kind).toBe("started")
  if (started.kind !== "started") throw new Error("spawn refused")
  return started
}

describe("isolated child spawn", () => {
  test("#given an isolated spawn #when its child starts #then the clone no longer counts as never run", async () => {
    // given
    const fixture = tempGitRepo()
    const owners: string[] = []
    class OwnerReadingRunner extends WritingRunner {
      override start(spec: ManagedStartSpec) {
        owners.push(readFileSync(join(dirname(spec.cwd), ".omo-isolation-owner.json"), "utf8"))
        return super.start(spec)
      }
    }
    const { manager } = makeIsolationManager({ fixture, runner: new OwnerReadingRunner() })

    // when
    await startAndSettle(manager)

    // then
    expect(owners).toHaveLength(1)
    expect(JSON.parse(owners[0] ?? "{}")).not.toHaveProperty("unstarted")
  })

  test("#given an isolated spawn waiting for a lane #when the lane is granted #then the clone counts as never run until then", async () => {
    // given
    const owners: string[] = []
    const secondStarted = Promise.withResolvers<void>()
    class OwnerReadingRunner extends WritingRunner {
      override start(spec: ManagedStartSpec) {
        owners.push(readFileSync(join(dirname(spec.cwd), ".omo-isolation-owner.json"), "utf8"))
        if (owners.length === 2) secondStarted.resolve()
        return super.start(spec)
      }
    }
    const runner = new OwnerReadingRunner()
    const config = isolationSettings({ default_concurrency: 1 })
    const { manager, store } = makeIsolationManager({ fixture: tempGitRepo(), runner, config })
    const first = await startAndSettle(manager)
    const second = await startAndSettle(manager)
    const base = store.load(second.task_id)?.isolation?.base_dir ?? ""

    // when
    const waiting = readFileSync(join(base, ".omo-isolation-owner.json"), "utf8")
    const firstDone = manager.waitFor(first.task_id)
    runner.settle(first.task_id, { status: "completed", finalResponse: "done" })
    await firstDone
    await secondStarted.promise
    const secondDone = manager.waitFor(second.task_id)
    await flush()
    runner.settle(second.task_id, { status: "completed", finalResponse: "done" })
    await secondDone

    // then
    expect(second.status).toBe("pending")
    expect(JSON.parse(waiting)).toHaveProperty("unstarted", true)
    expect(JSON.parse(owners[1] ?? "{}")).not.toHaveProperty("unstarted")
  })

  for (const [end, outcome, merged] of [
    ["finished", { status: "completed", finalResponse: "done" }, "applied"],
    ["failed", { status: "error", failure: { kind: "child_error", message: "boom" } }, "retained"],
  ] as const)
    test(`#given an isolated task that has ${end} #when it gets another message #then the send is refused and says what to do`, async () => {
      const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
      const { manager, store } = makeIsolationManager({ fixture: tempGitRepo(), runner })
      const { task_id } = await startAndSettle(manager)
      const terminal = manager.waitFor(task_id)
      runner.settle(task_id, outcome as RunnerOutcome)
      expect((await terminal).isolation?.merge_result?.kind).toBe(merged)
      const before = store.load(task_id)

      const sent = await manager.sendToTask({ idOrName: task_id, message: "one more file" })

      expect(sent).toMatchObject({
        kind: "admission_refused",
        reason: expect.stringMatching(/^isolated_not_revivable: .*new task/),
      })
      expect(store.load(task_id)).toEqual(before)
    })

  test("#given an isolated task whose changes are being captured #when it gets a message #then the send is refused", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
    const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const isolation = {
      ...runtime,
      async captureDelta(...args: Parameters<typeof runtime.captureDelta>) {
        const delta = await runtime.captureDelta(...args)
        entered.resolve()
        await resume.promise
        return delta
      },
    }
    const { manager } = makeIsolationManager({ fixture, runner, isolation })
    const { task_id } = await startAndSettle(manager)
    const terminal = manager.waitFor(task_id)
    runner.settle(task_id, { status: "completed", finalResponse: "done" })
    await entered.promise
    try {
      const sent = await manager.sendToTask({ idOrName: task_id, message: "one more file", deliverAs: "steer" })
      expect(sent).toMatchObject({
        kind: "admission_refused",
        reason: expect.stringMatching(/^isolated_not_revivable: /),
      })
    } finally {
      resume.resolve()
    }
    expect((await terminal).isolation?.merge_result?.kind).toBe("applied")
  })

  for (const [end, outcome, merged] of [
    ["finished", { status: "completed", finalResponse: "done" }, "applied"],
    ["failed", { status: "error", failure: { kind: "child_error", message: "boom" } }, "retained"],
  ] as const)
    test(`#given an isolated task that has ${end} #when its child starts a run by itself #then the run is refused and the task stays as it ended`, async () => {
      const fixture = tempGitRepo()
      const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
      const store = createTaskRecordStore({ project_dir: fixture.projectDir })
      const answered = Promise.withResolvers<string>()
      const { manager } = makeIsolationManager({
        fixture,
        runner,
        store: {
          ...store,
          appendEvent(id, event) {
            const written = store.appendEvent(id, event)
            if (event.type.startsWith("task_self_resume")) answered.resolve(event.type)
            return written
          },
        },
      })
      const { task_id } = await startAndSettle(manager)
      const terminal = manager.waitFor(task_id)
      runner.settle(task_id, outcome as RunnerOutcome)
      const ended = await terminal
      expect(ended.isolation?.merge_result?.kind).toBe(merged)

      const child = runner.handles.get(task_id)
      if (child === undefined) throw new Error("no child handle")
      const disposed = Promise.withResolvers<void>()
      spyOn(child.handle, "dispose").mockImplementation(async () => disposed.resolve())
      child.selfResume()

      expect(await answered.promise).toBe("task_self_resume_refused")
      const after = store.load(task_id)
      expect(after?.status).toBe(ended.status)
      expect(after?.notification.run_epoch).toBe(ended.notification.run_epoch)
      await disposed.promise
    })

  test("#given an ended isolated task whose merge result could not be saved #when its child starts a run by itself #then the run is still refused", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
    const store = createTaskRecordStore({ project_dir: fixture.projectDir })
    const answered = Promise.withResolvers<string>()
    const { manager } = makeIsolationManager({
      fixture,
      runner,
      store: {
        ...store,
        mutate(id, mutation) {
          return store.mutate(id, (fresh) => {
            const next = mutation(fresh)
            if (next.isolation?.merge_result !== undefined) throw new Error("merge result write failed")
            return next
          })
        },
        appendEvent(id, event) {
          const written = store.appendEvent(id, event)
          if (event.type.startsWith("task_self_resume")) answered.resolve(event.type)
          return written
        },
      },
    })
    const { task_id } = await startAndSettle(manager)
    const terminal = manager.waitFor(task_id)
    runner.settle(task_id, { status: "completed", finalResponse: "done" })
    expect((await terminal).isolation?.merge_result).toBeUndefined()

    runner.handles.get(task_id)?.selfResume()

    expect(await answered.promise).toBe("task_self_resume_refused")
    expect(store.load(task_id)?.status).toBe("completed")
  })

  test("#given an event log that cannot be written #when an ended isolated child starts a run by itself #then the child is still ended", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
    const store = createTaskRecordStore({ project_dir: fixture.projectDir })
    const { manager } = makeIsolationManager({
      fixture,
      runner,
      store: {
        ...store,
        appendEvent(id, event) {
          if (event.type === "task_self_resume_refused") throw new Error("event log unavailable")
          return store.appendEvent(id, event)
        },
      },
    })
    const { task_id } = await startAndSettle(manager)
    const terminal = manager.waitFor(task_id)
    runner.settle(task_id, { status: "completed", finalResponse: "done" })
    await terminal
    const child = runner.handles.get(task_id)
    if (child === undefined) throw new Error("no child handle")
    const disposed = Promise.withResolvers<void>()
    spyOn(child.handle, "dispose").mockImplementation(async () => disposed.resolve())

    child.selfResume()

    await disposed.promise
  })

  test("#given a paused isolated task #when it gets a message #then its checkout is not called closed", async () => {
    const { manager, store } = makeIsolationManager({ fixture: tempGitRepo(), runner: new WritingRunner() })
    const { task_id } = await startAndSettle(manager)
    expect(store.transition(task_id, { type: "pause", timestamp: new Date().toISOString() }).applied).toBe(true)
    const sent = await manager.sendToTask({ idOrName: task_id, message: "one more file" })
    expect(sent.kind).toBe("not_continuable")
  })

  test("#given an isolated task that still works #when it gets a message #then the child receives it", async () => {
    const runner = new WritingRunner()
    const { manager } = makeIsolationManager({ fixture: tempGitRepo(), runner })
    const { task_id } = await startAndSettle(manager)
    const sent = await manager.sendToTask({ idOrName: task_id, message: "one more file", deliverAs: "steer" })
    expect(sent.kind).toBe("steered")
  })

  test.each(["replace", "start"])(
    "#given a prepared clone #when %s fails #then the unused clone is removed",
    async (stage) => {
      const fixture = tempGitRepo()
      const runner = new WritingRunner([])
      const store = createTaskRecordStore({ project_dir: fixture.projectDir })
      let clone: string | undefined
      const { manager } = makeIsolationManager({
        fixture,
        runner,
        store: {
          ...store,
          replace(record) {
            clone = record.isolation?.merged_dir
            if (stage === "replace" && clone && existsSync(clone)) throw new Error("cannot persist prepared clone")
            return store.replace(record)
          },
          transition(id, event) {
            if (stage === "start" && event.type === "start") throw new Error("cannot persist start")
            return store.transition(id, event)
          },
        },
      })
      const result = await manager.start(isolatedSpec())
      expect(result.kind).toBe("start_failed")
      if (!clone) throw new Error("isolation was never prepared")
      expect(existsSync(clone)).toBe(false)
      expect(runner.startedSpecs).toHaveLength(0)
    },
  )

  test("#given a prepared clone #when host admission expires before launch #then the unused clone is removed", async () => {
    const fixture = tempGitRepo()
    const store = createTaskRecordStore({ project_dir: fixture.projectDir })
    const runner = new WritingRunner([])
    const admission = new AbortController()
    const lifetime = new AbortController()
    let clone: string | undefined
    const { manager } = makeIsolationManager({
      fixture,
      runner,
      captureStartAuthority: () => ({
        admissionSignal: admission.signal,
        lifetimeSignal: lifetime.signal,
        assertAdmission: () => admission.signal.throwIfAborted(),
        assertLifetime: () => lifetime.signal.throwIfAborted(),
      }),
      store: {
        ...store,
        replace(record) {
          const result = store.replace(record)
          if (record.isolation) {
            clone = record.isolation.merged_dir
            admission.abort(new Error("host admission expired"))
          }
          return result
        },
      },
    })

    const result = await manager.start(isolatedSpec())

    expect(result.kind).toBe("start_failed")
    if (!clone) throw new Error("start did not persist the clone")
    expect(existsSync(clone)).toBe(false)
    expect(runner.startedSpecs).toHaveLength(0)
  })

  test.each(["uncommitted", "committed", "queued", "drop-failed"])(
    "#given a committed start #when failure persistence throws (%s) #then only a terminal task releases its clone",
    async (stage) => {
      const committed = stage !== "uncommitted"
      const queued = stage === "queued" || stage === "drop-failed"
      const fixture = tempGitRepo()
      const store = createTaskRecordStore({ project_dir: fixture.projectDir })
      const runner = new WritingRunner([])
      let clone: string | undefined
      const { manager } = makeIsolationManager({
        fixture,
        runner,
        store: {
          ...store,
          transition(id, event) {
            const outcome = store.transition(id, event)
            if (event.type === "start") {
              clone = outcome.record.isolation?.merged_dir
              if (queued) {
                store.mutate(id, (fresh) => ({
                  ...fresh,
                  pending_steering: [{ id: "pending", message: "follow up", deliver_as: "steer" }],
                }))
              }
              throw new Error("audit append failed")
            }
            return outcome
          },
          mutate(id, mutation) {
            if (stage === "drop-failed" && store.load(id)?.status === "error") throw new Error("queue write failed")
            return store.mutate(id, mutation)
          },
          markSpawnFailed(record, message) {
            if (committed) store.markSpawnFailed(record, message)
            throw new Error("failure lock unavailable")
          },
        },
      })
      const result = await manager.start(isolatedSpec({ name: "retryable" }))
      if (result.kind !== "start_failed") throw new Error("expected failed launch")
      expect(result.error_message).not.toContain("failure lock unavailable")
      if (!clone) throw new Error("start did not persist the clone")
      const persisted = store.list().records
      expect(persisted).toHaveLength(1)
      expect(persisted[0]?.status).toBe(committed ? "error" : "running")
      if (stage === "queued") {
        expect(persisted[0]?.pending_steering ?? []).toHaveLength(0)
        expect(persisted[0]?.error_message).toBe(
          `${result.error_message}\n1 queued message was not delivered. Resend it to a new task.`,
        )
      } else if (committed) expect(persisted[0]?.error_message).toBe(result.error_message)
      else expect(result.error_message).toContain("uncertain")
      expect(persisted[0]?.isolation?.merged_dir).toBe(clone)
      expect(existsSync(clone)).toBe(!committed)
      expect(runner.startedSpecs).toHaveLength(0)
      if (committed) {
        const retry = await manager.start(isolatedSpec({ name: "retryable" }))
        if (retry.kind !== "start_failed") throw new Error("expected repeated refusal")
        expect(store.load(retry.task_id)?.name).toBe("retryable")
        const audit = readFileSync(taskEventLogPath(store.stateDir, result.task_id), "utf8")
        expect(audit.match(/"type":"task_start_failed"/g)).toHaveLength(1)
      }
    },
  )

  test("#given a waiter during preparation #when neither refusal write succeeds #then the waiter receives uncertainty", async () => {
    const fixture = tempGitRepo()
    const store = createTaskRecordStore({ project_dir: fixture.projectDir })
    let waiting: Promise<unknown> | undefined
    const { manager } = makeIsolationManager({
      fixture,
      runner: new WritingRunner([]),
      store: {
        ...store,
        replace(record) {
          waiting = manager
            .waitFor(record.task_id, { signal: AbortSignal.timeout(2000) })
            .catch((error: unknown) => error)
          throw new Error("cannot persist prepared clone")
        },
        transition() {
          throw new Error("start lock unavailable")
        },
        markSpawnFailed() {
          throw new Error("failure lock unavailable")
        },
      },
    })
    const result = await manager.start(isolatedSpec())
    if (result.kind !== "start_failed") throw new Error("expected failed preparation")
    expect(result.error_message).toContain("uncertain")
    expect(result.error_message).not.toContain("failure lock unavailable")
    expect(await waiting).toMatchObject({ code: "child_observation_uncertain" })
  })

  test("#given an isolated child that writes a file #when it completes #then the write lands in the parent checkout and the clone is gone", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
    const { manager, store } = makeIsolationManager({ fixture, runner })

    const started = await startAndSettle(manager)
    const spawned = runner.startedSpecs[0]
    expect(spawned?.cwd).not.toBe(fixture.repoRoot)
    expect(existsSync(join(fixture.repoRoot, "a.txt"))).toBe(false)

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    expect(readFileSync(join(fixture.repoRoot, "a.txt"), "utf8")).toBe("from the child\n")
    expect(record.isolation?.merge_result?.kind).toBe("applied")
    expect(record.isolation?.merge_result?.changesApplied).toBe(true)
    expect(typeof record.isolation?.merge_result?.duration_ms).toBe("number")
    expect(existsSync(record.isolation?.base_dir ?? "")).toBe(false)
    expect(store.load(started.task_id)?.isolation?.merge_result?.kind).toBe("applied")
  })

  test("#given a completed isolated child #when the completion notification is built #then its details and rendered line carry the isolation outcome", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "child\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    const details = buildCompletionDetails(record)
    expect(details.isolation?.kind).toBe("applied")
    expect(details.isolation?.changes_applied).toBe(true)
    expect(details.isolation?.backend.length).toBeGreaterThan(0)
    expect((details.isolation?.summary_path ?? "").length).toBeGreaterThan(0)
    expect(completionMessageLines([details]).join("\n")).toContain(
      `isolation: applied via ${details.isolation?.backend}`,
    )

    const toolDetails = recordDetails(record, "spawn")
    expect(toolDetails.isolation?.kind).toBe("applied")
    expect(toolDetails.isolation?.files_changed).toBeGreaterThan(0)
  })

  test("#given the parent edited the same file during the run #when the child completes #then nothing is applied and the workspace is retained beside its patch", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "seed.txt", content: "child edit\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    writeFileSync(join(fixture.repoRoot, "seed.txt"), "parent edit\n")

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    expect(record.isolation?.merge_result?.kind).toBe("not-applied")
    expect(record.isolation?.merge_result?.changesApplied).toBe(false)
    expect(readFileSync(join(fixture.repoRoot, "seed.txt"), "utf8")).toBe("parent edit\n")
    expect(existsSync(record.isolation?.merge_result?.patchPath ?? "")).toBe(true)
    const base = record.isolation?.base_dir ?? ""
    const siblings = readdirSync(dirname(base))
    expect(siblings.some((entry) => entry.startsWith(`${basename(base)}.retained-`))).toBe(true)
  })

  test("#given a child that made its own repository #when it completes #then the workspace is retained and the record names it", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    Bun.spawnSync(["git", "init", join(runner.startedSpecs[0]?.cwd ?? "", "made-here")])

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    expect(record.isolation?.merge_result?.error).toContain("made-here")
    const base = record.isolation?.base_dir ?? ""
    const siblings = readdirSync(dirname(base))
    expect(siblings.some((entry) => entry.startsWith(`${basename(base)}.retained-`))).toBe(true)
  })

  test("#given an isolated child that is cancelled #when it settles #then the delta is retained as artifacts and nothing is merged", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "abandoned\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "cancelled" })
    const record = await terminal

    expect(record.status).toBe("cancelled")
    expect(record.isolation?.merge_result?.kind).toBe("retained")
    expect(record.isolation?.merge_result?.changesApplied).toBe(false)
    expect(existsSync(join(fixture.repoRoot, "a.txt"))).toBe(false)
    expect(existsSync(record.isolation?.merge_result?.patchPath ?? "")).toBe(true)
  })

  for (const phase of ["capture", "apply", "cleanup"] as const) {
    test(`#given a completed child #when the manager cancels during ${phase} #then the terminal state agrees with the checkout`, async () => {
      const fixture = tempGitRepo()
      const runner = new WritingRunner([{ path: "seed.txt", content: "child edit\n" }])
      const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
      const store = createTaskRecordStore(ownedTaskState(fixture.projectDir))
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const receipt = Promise.withResolvers<void>()
      const pause = () => {
        entered.resolve()
        return resume.promise
      }
      const { manager } = makeIsolationManager({
        fixture,
        runner,
        isolation: {
          ...runtime,
          async captureDelta(dir, baseline) {
            const delta = await runtime.captureDelta(dir, baseline)
            if (phase === "capture") await pause()
            return delta
          },
          async merge(options) {
            const result = await runtime.merge(options)
            if (phase === "apply") await pause()
            return result
          },
          async cleanup(handle) {
            if (phase !== "cleanup") return runtime.cleanup(handle)
            await pause()
            throw new Error("workspace busy")
          },
        },
        store: {
          ...store,
          mutate(id, update) {
            const record = store.mutate(id, update)
            if (record?.isolation?.merge_result !== undefined) receipt.resolve()
            return record
          },
        },
      })
      const { task_id } = await startAndSettle(manager)
      const terminal = manager.waitFor(task_id)
      runner.settle(task_id, { status: "completed", finalResponse: "done" })
      await entered.promise
      const cancellation = manager.cancelTask(task_id)
      try {
        if (phase === "capture") await cancellation
      } finally {
        resume.resolve()
      }

      // A successful cancel can wake waiters before the retained patch has been written.
      const [cancel, observed] = await Promise.all([cancellation, terminal])
      if (phase === "capture") await receipt.promise
      const record = store.load(task_id)
      const result = record?.isolation?.merge_result
      const parent = readFileSync(join(fixture.repoRoot, "seed.txt"), "utf8")
      const actual = {
        cancel: cancel.kind,
        waiter: observed.status,
        status: record?.status,
        kind: result?.kind,
        applied: result?.changesApplied,
        parent,
      }
      if (phase === "capture") {
        expect(actual).toEqual({
          cancel: "cancelled",
          waiter: "cancelled",
          status: "cancelled",
          kind: "retained",
          applied: false,
          parent: "seed\n",
        })
        expect(readFileSync(result?.patchPath ?? "", "utf8")).toContain("+child edit")
      } else {
        expect(actual).toEqual({
          cancel: "noop",
          waiter: "completed",
          status: "completed",
          kind: "applied",
          applied: true,
          parent: "child edit\n",
        })
        expect(cancel).toMatchObject({ status: "completed" })
        if (phase === "cleanup") {
          expect(observed.isolation?.merge_result?.error).toContain("workspace busy")
        }
      }
    })
  }

  test("#given a cancel that waits for a started merge #when the run is let go before its end is recorded #then the cancel returns without marking applied work cancelled", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "seed.txt", content: "child edit\n" }])
    const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const cleaned = Promise.withResolvers<void>()
    const { manager } = makeIsolationManager({
      fixture,
      runner,
      isolation: {
        ...runtime,
        async merge(options) {
          const result = await runtime.merge(options)
          entered.resolve()
          await resume.promise
          return result
        },
        cleanup: (handle) => runtime.cleanup(handle).finally(cleaned.resolve),
      },
    })
    const { task_id } = await startAndSettle(manager)
    runner.settle(task_id, { status: "completed", finalResponse: "done" })
    await entered.promise

    try {
      const cancellation = manager.cancelTask(task_id)
      manager.forget(task_id, { path: "park" })
      expect((await cancellation).kind).toBe("noop")
      expect(manager.get(task_id)?.status).toBe("running")
    } finally {
      resume.resolve()
      await cleaned.promise
    }
  })

  test("#given an isolated child that errors #when it settles #then the delta is retained and never merged", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "half done\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "error", failure: { kind: "child-turn-failed", message: "boom" } })
    const record = await terminal

    expect(record.status).toBe("error")
    expect(record.isolation?.merge_result?.kind).toBe("retained")
    expect(existsSync(join(fixture.repoRoot, "a.txt"))).toBe(false)
  })

  test("#given task.isolation.enabled #when a child spawns without the parameter #then it is isolated, and an explicit isolated:false overrides it", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager } = makeIsolationManager({
      fixture,
      runner,
      config: isolationSettings({ isolation: { enabled: true } }),
    })

    const inherited = await manager.start({ prompt: "p", parent_session_id: "parent-1", depth: 1, category: "quick" })
    expect(inherited.kind).toBe("started")
    expect(runner.startedSpecs[0]?.cwd).not.toBe(fixture.repoRoot)

    const overridden = await manager.start({
      prompt: "p",
      parent_session_id: "parent-1",
      depth: 1,
      category: "quick",
      isolated: false,
    })
    expect(overridden.kind).toBe("started")
    expect(runner.startedSpecs[1]?.cwd).toBe(fixture.repoRoot)
    if (overridden.kind === "started") expect(manager.get(overridden.task_id)?.isolation).toBeUndefined()
  })

  test("#given a cwd that is not a git checkout #when an isolated child is requested #then the spawn is refused typed, no record stays running and the lease is released", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager, store } = makeIsolationManager({
      fixture,
      runner,
      cwd: fixture.projectDir,
      config: isolationSettings({ default_concurrency: 1 }),
    })

    const refused = await manager.start(isolatedSpec())
    expect(refused.kind).toBe("start_failed")
    if (refused.kind !== "start_failed") throw new Error("expected a refusal")
    expect(refused.failure_kind).toBe("isolation_unavailable")
    expect(refused.error_message).toContain("not a git checkout")
    expect(runner.startedSpecs).toHaveLength(0)
    await flush()
    expect(store.list().records.every((record) => record.status !== "running")).toBe(true)

    const next = await manager.start({ prompt: "p", parent_session_id: "parent-1", depth: 1, category: "quick" })
    expect(next.kind).toBe("started")
    if (next.kind === "started") expect(next.status).toBe("running")
  })

  test("#given task.isolation.enabled #when a DAG node spawns through the manager #then the node runs in a clone without any per-node field", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager, store } = makeIsolationManager({
      fixture,
      runner,
      config: isolationSettings({ isolation: { enabled: true } }),
    })

    const started = await manager.startOwned(
      { prompt: "node work", parent_session_id: "parent-1", depth: 1, category: "quick" },
      { kind: "dag", runId: "run-1" as DagRunId, nodeId: "node-a" as DagNodeId, fingerprint: "fp-1" },
    )

    expect(started.kind).toBe("started")
    if (started.kind !== "started") throw new Error("node spawn refused")
    expect(runner.startedSpecs[0]?.cwd).not.toBe(fixture.repoRoot)
    expect(store.load(started.task_id)?.spawn_spec?.cwd).toBe(store.load(started.task_id)?.isolation?.merged_dir)
  })

  test("#given a spawned isolated child #when its spawn spec is persisted #then the clone is recorded for a later rebuild and the baseline is on disk", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager, store } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    const record = store.load(started.task_id)

    expect(record?.spawn_spec?.cwd).toBe(record?.isolation?.merged_dir)
    expect(record?.isolation?.mode).toBe("patch")
    expect(record?.isolation?.apply).toBe(true)
    expect(existsSync(join(store.stateDir, "isolation", started.task_id, "baseline.json"))).toBe(true)
  })
})

describe("isolated copy that does not match its baseline", () => {
  // The user's editor writes between the baseline and the copy, on every system through the plain copy backend.
  function editingWhileCopied(fixture: ReturnType<typeof tempGitRepo>, edits: number) {
    const real = createIsolationRuntime({ homeDir: fixture.homeDir })
    const copies: string[] = []
    const runtime = {
      ...real,
      async ensure(input: Parameters<typeof real.ensure>[0]) {
        if (copies.length < edits) writeFileSync(join(fixture.repoRoot, "seed.txt"), `user ${copies.length}\n`)
        const handle = await real.ensure({ ...input, preferred: "rcopy" })
        copies.push(handle.baseDir)
        return handle
      },
    }
    return { runtime, copies }
  }

  test("#given one edit while the copy is made #when the child settles #then the copy is taken again and the edit survives", async () => {
    // given
    const fixture = tempGitRepo()
    const { runtime, copies } = editingWhileCopied(fixture, 1)
    const runner = new WritingRunner([{ path: "child.txt", content: "child\n" }])
    const { manager } = makeIsolationManager({ fixture, runner, isolation: runtime })

    // when
    const child = await startAndSettle(manager)
    const done = manager.waitFor(child.task_id)
    runner.settle(child.task_id, { status: "completed", finalResponse: "done" })
    await done

    // then
    expect(copies).toHaveLength(2)
    expect(readFileSync(join(fixture.repoRoot, "seed.txt"), "utf8")).toBe("user 0\n")
    expect(readFileSync(join(fixture.repoRoot, "child.txt"), "utf8")).toBe("child\n")
  })

  test("#given files that keep changing #when an isolated child is started #then it is refused, naming them, and no copy stays", async () => {
    // given
    const fixture = tempGitRepo()
    const { runtime, copies } = editingWhileCopied(fixture, Number.POSITIVE_INFINITY)
    const runner = new WritingRunner()
    const { manager } = makeIsolationManager({ fixture, runner, isolation: runtime })

    // when
    const refused = await manager.start(isolatedSpec())

    // then
    expect(JSON.stringify(refused)).toContain("seed.txt")
    expect(refused.kind).not.toBe("started")
    expect(runner.startedSpecs).toEqual([])
    expect(copies.filter((base) => existsSync(base))).toEqual([])
  })
})
