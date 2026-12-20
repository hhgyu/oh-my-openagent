// Regression for the dag_530ad299 starvation class: admission is dependency-frontier, so a node
// whose dependsOn are all completed must start while an UNRELATED sibling that shares its wave
// keeps running. Adapted (event-driven, no wall-clock waits) from the failing-first repro at
// .omo/evidence/20260825-dag-dep-frontier/baseline-repro/dag-stall-repro.test.ts (R2), which
// timed out RED on origin/dev: the strict wave barrier held lane-b behind lane-c for as long as
// lane-c ran (production: hours).
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ManagerStartSpec, TaskManager } from "../manager/types"
import type { TaskRecord, TaskStatus } from "../state"
import { dagNodeSteeredEvent, dagNodeTransitionedEvent } from "./events"
import { compileDag, type DagDefinition } from "./graph"
import type { DagRunRecordV1 } from "./manager"
import { controlJournal } from "./node-control-context"
import type { DagTaskOwner, OwnedStartResult } from "./owner"
import { persistDagNodeResult } from "./results"
import { createDagScheduler, type DagSchedulerOptions } from "./scheduler"
import { createDagFileStore, type DagFileStore } from "./store"
import type { DagNodeId, DagRunEvent, DagRunId } from "./types"

// See scheduler.test.ts: Bun honours a preload's setDefaultTimeout only for the first test file
// of a run; every later file silently reverts to 5000ms, which undershoots these file-store cases
// on a windows runner.
setDefaultTimeout(process.platform === "win32" ? 60_000 : 20_000)

const runId = "run-frontier" as DagRunId
const parentSessionId = "ses-frontier-parent"
const rootSessionId = "ses-frontier-root"

const cleanupRoots: string[] = []

afterEach(() => {
  for (const root of cleanupRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function tempProject(): string {
  const directory = fs.mkdtempSync(join(tmpdir(), "senpi-dag-frontier-"))
  cleanupRoots.push(directory)
  return directory
}

function node(id: string, dependsOn: readonly string[] = []) {
  return { id, prompt: `do ${id}`, category: "quick", ...(dependsOn.length === 0 ? {} : { dependsOn }) } as const
}

function definition(nodes: DagDefinition["nodes"]): DagDefinition {
  return { key: "frontier-test", name: "frontier test", nodes }
}

function recordFor(input: DagDefinition, id: DagRunId = runId): DagRunRecordV1 {
  const createdAt = "2026-08-25T00:00:00.000Z"
  const compiled = compileDag(input, { at: createdAt })
  if (!compiled.ok) throw new Error("test DAG did not compile")
  return {
    schemaVersion: 1,
    checkpointSeq: 0,
    runId: id,
    runKey: input.key,
    name: input.name,
    parentSessionId,
    rootSessionId,
    definitionFingerprint: "definition-fingerprint",
    definition: {
      key: input.key,
      name: input.name,
      nodes: input.nodes.map((entry) => ({ ...entry, effectivePrompt: entry.prompt })),
    },
    status: "pending",
    generation: 1,
    createdAt,
    updatedAt: createdAt,
    nodes: compiled.nodes,
    edges: compiled.edges,
    waves: compiled.waves,
    criticalPath: compiled.criticalPath,
    bottlenecks: compiled.bottlenecks,
    diagnostics: compiled.diagnostics,
  }
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve = (_value: T): void => undefined
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

type FakeOptions = {
  readonly residencyLimit?: number
  readonly holdNode?: string
}

class FrontierFakeManager implements TaskManager {
  readonly starts: string[] = []
  readonly attempts: string[] = []
  readonly denials: string[] = []
  readonly waitSignals = new Map<string, AbortSignal>()
  readonly #options: FakeOptions
  readonly #tasks = new Map<
    string,
    {
      record: TaskRecord
      readonly completion: Promise<TaskRecord>
      readonly resolveCompletion: (record: TaskRecord) => void
    }
  >()
  readonly #startedSignals = new Map<string, ReturnType<typeof deferred<void>>>()
  readonly #deniedSignals = new Map<string, ReturnType<typeof deferred<void>>>()
  // Session-scoped residency wake, mirroring the real manager: armed per parent session, fired
  // whenever a resident of that session settles (#8396).
  readonly #residencyWaiters = new Map<string, ReturnType<typeof deferred<void>>>()
  #taskCounter = 0

  constructor(options: FakeOptions = {}) {
    this.#options = options
  }

  whenStarted(nodeId: string): Promise<void> {
    let signal = this.#startedSignals.get(nodeId)
    if (signal === undefined) {
      signal = deferred<void>()
      this.#startedSignals.set(nodeId, signal)
    }
    if (this.starts.includes(nodeId)) signal.resolve()
    return signal.promise
  }

  whenDenied(nodeId: string): Promise<void> {
    let signal = this.#deniedSignals.get(nodeId)
    if (signal === undefined) {
      signal = deferred<void>()
      this.#deniedSignals.set(nodeId, signal)
    }
    if (this.denials.includes(nodeId)) signal.resolve()
    return signal.promise
  }

  residencyChanged(session: string): Promise<void> {
    let waiter = this.#residencyWaiters.get(session)
    if (waiter === undefined) {
      waiter = deferred<void>()
      this.#residencyWaiters.set(session, waiter)
    }
    return waiter.promise
  }

  #notifyResidency(session: string): void {
    const waiter = this.#residencyWaiters.get(session)
    if (waiter === undefined) return
    this.#residencyWaiters.delete(session)
    waiter.resolve()
  }

  recordOf(nodeId: string): TaskRecord | undefined {
    return [...this.#tasks.values()].find((entry) => String(entry.record.owner?.nodeId) === nodeId)?.record
  }

  complete(nodeId: string, status: TaskStatus = "completed"): void {
    const entry = [...this.#tasks.values()].find((candidate) => String(candidate.record.owner?.nodeId) === nodeId)
    if (entry === undefined) throw new Error(`unknown fake task for ${nodeId}`)
    entry.record = {
      ...entry.record,
      status,
      updated_at: "2026-08-25T00:00:01.000Z",
      ...(status === "completed" ? { final_response: `done ${nodeId}` } : { error_message: `${status} ${nodeId}` }),
    }
    entry.resolveCompletion(entry.record)
    this.#notifyResidency(entry.record.parent_session_id)
  }

  async startOwned(_spec: ManagerStartSpec, owner: DagTaskOwner): Promise<OwnedStartResult> {
    const nodeId = String(owner.nodeId)
    this.attempts.push(nodeId)
    if (nodeId === this.#options.holdNode) {
      return { kind: "held", pauseSeq: 1, root_session_id: rootSessionId, task_id: `held-${nodeId}` }
    }
    const existing = this.recordOf(nodeId)
    if (existing !== undefined) {
      return {
        kind: "started",
        reused: true,
        task_id: existing.task_id,
        status: existing.status,
        name: existing.name ?? existing.task_id,
      }
    }
    const limit = this.#options.residencyLimit ?? Number.POSITIVE_INFINITY
    const residents = [...this.#tasks.values()]
      .filter((entry) => entry.record.status === "pending" || entry.record.status === "running")
      .map((entry) => entry.record)
    if (residents.length >= limit) {
      this.denials.push(nodeId)
      this.#deniedSignals.get(nodeId)?.resolve()
      return {
        kind: "residency_denied",
        reason: "resident child cap reached",
        cause: "residents",
        max_children: limit,
        residents: residents.map((record) => ({
          task_id: record.task_id,
          name: record.name ?? record.task_id,
          status: record.status,
        })),
      }
    }
    this.#taskCounter += 1
    const taskId = `task-${this.#taskCounter}`
    const completion = deferred<TaskRecord>()
    this.#tasks.set(taskId, {
      record: {
        task_id: taskId,
        name: nodeId,
        parent_session_id: parentSessionId,
        root_session_id: rootSessionId,
        depth: 1,
        category: "quick",
        execution_mode: "in-process",
        model: "fake-model",
        notify_on_terminal: true,
        owner,
        status: "running",
        residency_state: "resident",
        created_at: "2026-08-25T00:00:00.000Z",
        updated_at: "2026-08-25T00:00:00.000Z",
        notification: { run_epoch: 1, notified_epoch: 0 },
      },
      completion: completion.promise,
      resolveCompletion: completion.resolve,
    })
    this.starts.push(nodeId)
    this.#startedSignals.get(nodeId)?.resolve()
    return { kind: "started", reused: false, task_id: taskId, status: "running", name: nodeId }
  }

  findOwnedTask(owner: Pick<DagTaskOwner, "kind" | "runId" | "nodeId">): TaskRecord | undefined {
    return this.recordOf(String(owner.nodeId))
  }

  waitFor(taskId: string, options?: { readonly signal?: AbortSignal }): Promise<TaskRecord> {
    const entry = this.#tasks.get(taskId)
    if (entry === undefined) throw new Error(`unknown fake task ${taskId}`)
    if (options?.signal !== undefined) this.waitSignals.set(taskId, options.signal)
    return entry.completion
  }

  start(): Promise<never> {
    throw new Error("not implemented")
  }
  continueTask(): Promise<never> {
    throw new Error("not implemented")
  }
  sendToTask(): Promise<never> {
    throw new Error("not implemented")
  }
  interruptTask(): Promise<never> {
    throw new Error("not implemented")
  }
  cancelTask(): Promise<never> {
    throw new Error("not implemented")
  }
  list(): readonly [] {
    return []
  }
  get(taskId: string): TaskRecord | undefined {
    return this.#tasks.get(taskId)?.record
  }
  forget(_taskId: string, _options: Parameters<TaskManager["forget"]>[1]): void {}
  getResidentHandle(): undefined {
    return undefined
  }
  subscribeChild(): () => void {
    return () => undefined
  }
  residentTaskIds(): readonly string[] {
    return []
  }
  promoteToBackground(): boolean {
    return false
  }
  wasBackground(): boolean {
    return true
  }
}

function frontierFixture(
  input: DagDefinition,
  manager: FrontierFakeManager,
  options: { readonly runId?: DagRunId; readonly store?: DagFileStore } = {},
) {
  const store = options.store ?? createDagFileStore({ project_dir: tempProject() })
  const id = options.runId ?? runId
  const initialRecord = recordFor(input, id)
  store.writeCheckpoint(id, initialRecord)
  let eventTime = Date.parse("2026-08-25T00:00:02.000Z")
  const scheduler = createDagScheduler({
    store,
    taskManager: manager,
    initialRecord,
    now: () => eventTime++,
  })
  const events = (): readonly DagRunEvent[] => store.readEvents(id, 0, { limit: 200 }).events
  return { scheduler, events, store }
}

type NodeTransition = Extract<DagRunEvent, { readonly type: "dag.node.transitioned" }>

// Resolves with the FIRST transition of the node the predicate accepts; subscribe before run().
function whenNodeTransition(
  scheduler: ReturnType<typeof createDagScheduler>,
  nodeId: string,
  accept: (event: NodeTransition) => boolean,
): Promise<NodeTransition> {
  return new Promise<NodeTransition>((resolve) => {
    const unsubscribe = scheduler.subscribe((event) => {
      if (event.type !== "dag.node.transitioned" || String(event.nodeId) !== nodeId || !accept(event)) return
      unsubscribe()
      resolve(event)
    })
  })
}

// Event-driven settle observation: resolves once the node reaches the state, never by sleeping.
function whenNodeState(scheduler: ReturnType<typeof createDagScheduler>, nodeId: string, state: string): Promise<void> {
  const current = scheduler.snapshot().nodes.find((entry) => String(entry.id) === nodeId)
  if (current?.state === state) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const unsubscribe = scheduler.subscribe((event) => {
      if (event.type !== "dag.node.transitioned" || String(event.nodeId) !== nodeId || event.to !== state) return
      unsubscribe()
      resolve()
    })
  })
}

describe("DAG scheduler dependency-frontier admission", () => {
  test("#given a dependent whose dependsOn completed #when an unrelated sibling keeps running #then the dependent is admitted at once (dag_530ad299)", async () => {
    // given - the incident shape: lane-a and lane-c share wave 0; lane-b depends ONLY on lane-a.
    const manager = new FrontierFakeManager()
    const { scheduler, events } = frontierFixture(
      definition([node("lane-a"), node("lane-c"), node("lane-b", ["lane-a"])]),
      manager,
    )

    // when - lane-a settles while lane-c keeps running (production: 2h+).
    const running = scheduler.run()
    await Promise.all([manager.whenStarted("lane-a"), manager.whenStarted("lane-c")])
    manager.complete("lane-a")
    await manager.whenStarted("lane-b")

    // then - lane-b started while lane-c is still running: dependency semantics, no wave barrier.
    expect(manager.starts).toEqual(["lane-a", "lane-c", "lane-b"])
    expect(manager.recordOf("lane-c")?.status).toBe("running")

    // and - wave events stay informational: wave 1 admitted lane-b even though wave 0 is open.
    const startedWaveOne = events().find((event) => event.type === "dag.wave.started" && event.waveIndex === 1)
    expect(startedWaveOne).toMatchObject({ nodeIds: ["lane-b"] })

    // cleanup - the run settles only once every node is terminal.
    manager.complete("lane-b")
    manager.complete("lane-c")
    const result = await running
    expect(result.status).toBe("completed")
    expect(result.nodes.map((entry) => `${entry.id}:${entry.state}`)).toEqual([
      "lane-a:completed",
      "lane-c:completed",
      "lane-b:completed",
    ])

    // and - the wave 1 grouping was reported BEFORE wave 0 finished grouping: interleaving is
    // expected under frontier admission, and both indexes still complete exactly once.
    const completedWaveZero = events().find((event) => event.type === "dag.wave.completed" && event.waveIndex === 0)
    expect(startedWaveOne?.seq).toBeLessThan(completedWaveZero?.seq ?? Number.POSITIVE_INFINITY)
  })

  test("#given a dependency still running #when the scheduler is active #then its dependent is not admitted before terminal", async () => {
    // given - the other half of the contract: frontier admission never bypasses dependsOn.
    const manager = new FrontierFakeManager()
    const { scheduler } = frontierFixture(definition([node("a"), node("b", ["a"]), node("c", ["a", "b"])]), manager)

    // when
    const running = scheduler.run()
    await manager.whenStarted("a")

    // then - b and c hold while a runs, even though nothing else occupies a slot.
    expect(manager.starts).toEqual(["a"])
    manager.complete("a")
    await manager.whenStarted("b")
    expect(manager.starts).toEqual(["a", "b"])
    expect(manager.recordOf("b")?.status).toBe("running")
    manager.complete("b")
    await manager.whenStarted("c")
    manager.complete("c")
    const result = await running

    expect(result.status).toBe("completed")
    expect(result.nodes.map((entry) => `${entry.id}:${entry.state}`)).toEqual([
      "a:completed",
      "b:completed",
      "c:completed",
    ])
  })

  test("#given frontier admission under the residency cap #when a slot frees #then the oldest denial is retried before newer ready nodes", async () => {
    // given - cap 1: b is denied behind a; c becomes ready the moment a completes.
    const manager = new FrontierFakeManager({ residencyLimit: 1 })
    const { scheduler } = frontierFixture(definition([node("a"), node("b"), node("c", ["a"])]), manager)

    // when
    const running = scheduler.run()
    await manager.whenStarted("a")
    expect(manager.attempts).toEqual(["a", "b"])
    manager.complete("a")
    await manager.whenStarted("b")

    // then - the freed slot goes to the oldest denial (b); c probes in the same batch and parks.
    expect(manager.attempts).toEqual(["a", "b", "b", "c"])
    expect(manager.starts).toEqual(["a", "b"])
    manager.complete("b")
    await manager.whenStarted("c")
    expect(manager.attempts).toEqual(["a", "b", "b", "c", "c"])
    manager.complete("c")
    const result = await running

    expect(result.status).toBe("completed")
    expect(result.nodes.every((entry) => entry.state === "completed")).toBe(true)
    expect(result.nodes.find((entry) => entry.id === "b")?.error).toBeUndefined()
  })

  test("#given a sibling run holding every resident slot of the session #when a second run starts #then its node queues for residency and is admitted once a sibling child settles (#8396)", async () => {
    // given - ONE task manager (one parent session) with cap 2; run A saturates it with two leaves.
    const manager = new FrontierFakeManager({ residencyLimit: 2 })
    const store = createDagFileStore({ project_dir: tempProject() })
    const runA = frontierFixture(definition([node("a1"), node("a2")]), manager, {
      runId: "run-frontier-a" as DagRunId,
      store,
    })
    const runB = frontierFixture(definition([node("b1")]), manager, { runId: "run-frontier-b" as DagRunId, store })
    const runningA = runA.scheduler.run()
    await Promise.all([manager.whenStarted("a1"), manager.whenStarted("a2")])

    // when - run B starts with nothing of its own attached; the only slot holders belong to run A.
    const b1Outcome = whenNodeTransition(
      runB.scheduler,
      "b1",
      (event) => event.to === "failed" || event.reason.kind === "residency_queued",
    )
    const runningB = runB.scheduler.run()
    await manager.whenDenied("b1")
    const outcome = await b1Outcome

    // then - b1 is parked as scheduled, not failed: run-local emptiness is not session emptiness.
    expect(outcome).toMatchObject({
      from: "scheduled",
      to: "scheduled",
      reason: { kind: "residency_queued", residents: 2, heldByOtherOwners: 2 },
    })
    const parked = runB.scheduler.snapshot().nodes.find((entry) => String(entry.id) === "b1")
    expect(parked?.state).toBe("scheduled")
    expect(parked?.error).toBeUndefined()

    // when - a sibling child of run A settles: the freed slot wakes run B without any of B's own tasks.
    manager.complete("a1")
    await manager.whenStarted("b1")

    // then - both runs settle clean; B's journal never recorded a failure.
    manager.complete("a2")
    manager.complete("b1")
    const [resultA, resultB] = await Promise.all([runningA, runningB])
    expect(resultA.status).toBe("completed")
    expect(resultB.status).toBe("completed")
    expect(runB.events().filter((event) => event.type === "dag.node.transitioned" && event.to === "failed")).toEqual([])
    expect(manager.starts).toEqual(["a1", "a2", "b1"])
  })

  test("#given frontier admission #when the run settles #then every wave index reports exactly one completed grouping with full membership", async () => {
    // given - staggered waves: wave 0 = slow + fast, wave 1 = mid (depends fast), wave 2 = last.
    const manager = new FrontierFakeManager()
    const { scheduler, events } = frontierFixture(
      definition([node("slow"), node("fast"), node("mid", ["fast"]), node("last", ["mid"])]),
      manager,
    )

    // when - fast/mid/last chain settles entirely while slow still runs.
    const running = scheduler.run()
    await Promise.all([manager.whenStarted("slow"), manager.whenStarted("fast")])
    manager.complete("fast")
    await manager.whenStarted("mid")
    manager.complete("mid")
    await manager.whenStarted("last")
    const lastCompleted = whenNodeState(scheduler, "last", "completed")
    manager.complete("last")
    await lastCompleted

    // then - waves 1 and 2 complete while wave 0 stays open; wave 0 completes only when slow
    // settles, and each index reports exactly one completion.
    const completions = events()
      .filter(
        (event): event is Extract<DagRunEvent, { type: "dag.wave.completed" }> => event.type === "dag.wave.completed",
      )
      .map((event) => event.waveIndex)
    expect(completions).toEqual([1, 2])
    manager.complete("slow")
    const result = await running

    expect(result.status).toBe("completed")
    const waveCompletions = events().filter(
      (event): event is Extract<DagRunEvent, { type: "dag.wave.completed" }> => event.type === "dag.wave.completed",
    )
    expect(waveCompletions.map((event) => event.waveIndex)).toEqual([1, 2, 0])
    expect(waveCompletions.find((event) => event.waveIndex === 0)).toMatchObject({ nodeIds: ["slow", "fast"] })
  })
})

describe("DAG scheduler foreign-commit wake (#7412)", () => {
  test("#given a sibling already attached #when admission is held #then the wait retires without cancelling the child", async () => {
    const manager = new FrontierFakeManager({ holdNode: "b" })
    const { scheduler } = frontierFixture(definition([node("a"), node("b")]), manager)
    const result = await scheduler.run()
    expect(result.status).toBe("paused")
    expect(manager.waitSignals.get("task-1")?.aborted).toBe(true)
    expect(manager.recordOf("a")?.status).toBe("running")
  })

  test.each(["before", "after"])(
    "#given a dequeued local failure #when notification arrives %s the fold starts #then the foreign completion wins",
    async (notification) => {
      const manager = new FrontierFakeManager()
      const { scheduler, store, events } = frontierFixture(definition([node("a")]), manager)
      const running = scheduler.run()
      await whenNodeState(scheduler, "a", "running")
      await new Promise<void>((resolve) => setImmediate(resolve))
      const initialRecord = store.readCheckpoint<DagRunRecordV1>(runId)
      if (!initialRecord) throw new Error("missing durable checkpoint")
      const foreign = controlJournal(
        { store, taskManager: manager, initialRecord } as DagSchedulerOptions,
        initialRecord,
      )
      manager.complete("a", "error")
      // The second yield lets the mailbox dequeue first, placing the notification behind settleOne.
      await Promise.resolve()
      if (notification === "after") await Promise.resolve()
      foreign.append(
        dagNodeTransitionedEvent({
          nodeId: "a" as DagNodeId,
          from: "running",
          to: "completed",
          reason: { kind: "succeeded" },
        }),
      )
      expect((await running).status).toBe("completed")
      expect(events().filter((event) => event.type === "dag.node.transitioned" && event.to === "failed")).toHaveLength(
        0,
      )
    },
  )

  test("#given a foreign completion #when a sibling fails #then its dependent is skipped without waiting for the stale child", async () => {
    const manager = new FrontierFakeManager()
    const { scheduler, store } = frontierFixture(definition([node("a"), node("b"), node("c", ["b"])]), manager)
    const running = scheduler.run()
    await whenNodeState(scheduler, "a", "running")
    await whenNodeState(scheduler, "b", "running")
    const initialRecord = store.readCheckpoint<DagRunRecordV1>(runId)
    if (!initialRecord) throw new Error("missing durable checkpoint")
    const foreign = controlJournal({ store, taskManager: manager, initialRecord } as DagSchedulerOptions, initialRecord)
    // Both commits land before the first notification refreshes the scheduler's checkpoint.
    foreign.append(dagNodeSteeredEvent({ nodeId: "a" as DagNodeId, taskId: "task-1", delivery: "steer" }))
    foreign.append(
      dagNodeTransitionedEvent({
        nodeId: "a" as DagNodeId,
        from: "running",
        to: "completed",
        reason: { kind: "succeeded" },
      }),
    )
    manager.complete("b", "error")
    await whenNodeState(scheduler, "b", "failed")
    expect(manager.waitSignals.get("task-1")?.aborted).toBe(true)
    const result = await running
    expect(result.status).toBe("failed")
    expect(result.nodes.find((n) => n.id === "c")?.state).toBe("skipped")
  })

  test("#given a dependent behind a foreign-journaled completion #when no attached settlement fires #then admission wakes and the dependent runs (dag_923ad20e)", async () => {
    // given - a's completion will land through a control-verb journal instance (the incident's
    // revive watcher), NEVER through the scheduler's own attached waitFor.
    const manager = new FrontierFakeManager()
    const { scheduler, events, store } = frontierFixture(definition([node("a"), node("b", ["a"])]), manager)
    const running = scheduler.run()
    await manager.whenStarted("a")
    // The incident node was attached and running when the foreign completion landed; arming any
    // earlier races the scheduler's own started transition, which would clobber the completion.
    await whenNodeState(scheduler, "a", "running")

    // when - a settles outside the scheduler: result persisted, completion journaled foreign.
    const durable = (): DagRunRecordV1 => {
      const record = store.readCheckpoint<DagRunRecordV1>(runId)
      if (record === null) throw new Error("missing durable checkpoint")
      return record
    }
    const child = manager.recordOf("a")
    if (child === undefined) throw new Error("missing fake child for a")
    const terminal = { ...child, status: "completed" as const, final_response: "done a" }
    const persisted = persistDagNodeResult({
      store,
      runId,
      nodeId: "a" as DagNodeId,
      record: terminal,
      now: () => Date.parse("2026-08-25T00:00:03.000Z"),
    })
    expect(persisted.kind).not.toBe("failed")
    const foreign = controlJournal(
      { store, taskManager: manager, initialRecord: durable() } as DagSchedulerOptions,
      durable(),
    )
    foreign.append(
      dagNodeTransitionedEvent({
        nodeId: "a" as DagNodeId,
        from: "running",
        to: "completed",
        reason: { kind: "succeeded" },
      }),
    )

    // then - the live scheduler refreshes off the foreign commit and admits b at once.
    await manager.whenStarted("b")
    manager.complete("b")
    const result = await running
    expect(result.status).toBe("completed")
    expect(manager.starts).toEqual(["a", "b"])

    // and - exactly one completed transition for a: the foreign commit, never a stale re-append.
    const aCompletions = events().filter(
      (event) => event.type === "dag.node.transitioned" && String(event.nodeId) === "a" && event.to === "completed",
    )
    expect(aCompletions).toHaveLength(1)

    // and - the normal exit releases a's still-pending waitFor, which no settlement will ever resolve.
    expect(manager.waitSignals.get("task-1")?.aborted).toBe(true)
  })
})

const ROUNDS = 40

// Hands the scheduler a fresh copy of each settled record, held by nothing but the scheduler, so a weak
// reference to it shows whether the scheduler still reaches the settlement after folding it.
class TrackedSettlements extends FrontierFakeManager {
  readonly settledCopies: WeakRef<TaskRecord>[] = []

  constructor(options: FakeOptions = {}) {
    super(options)
  }

  override waitFor(taskId: string): Promise<TaskRecord> {
    return super.waitFor(taskId).then((record) => {
      const copy = { ...record, final_response: "x".repeat(64 * 1024) }
      this.settledCopies.push(new WeakRef(copy))
      return copy
    })
  }

  reachableSettlements(): number {
    return this.settledCopies.filter((ref) => ref.deref() !== undefined).length
  }
}

async function collect(): Promise<void> {
  for (let pass = 0; pass < 8; pass += 1) {
    Bun.gc(true)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function completeAll(manager: FrontierFakeManager, ids: readonly string[]): Promise<void> {
  for (const id of ids) manager.complete(id)
  await new Promise<void>((resolve) => setImmediate(resolve))
}

describe("DAG settle loops release what they waited on (#16582)", () => {
  test("#given a run that stays alive #when its settle loop folds one child after another #then every folded settlement is collectable", async () => {
    // given - a chain, so each fold happens in the frontier's settle loop while the run keeps going
    const ids = Array.from({ length: ROUNDS + 1 }, (_, index) => `n${index}`)
    const manager = new TrackedSettlements()
    const { scheduler } = frontierFixture(
      definition(ids.map((id, index) => node(id, index === 0 ? [] : [ids[index - 1] as string]))),
      manager,
    )
    const done = scheduler.run()

    // when - every node but the last completes and is folded
    for (const id of ids.slice(0, -1)) {
      await manager.whenStarted(id)
      const folded = whenNodeState(scheduler, id, "completed")
      manager.complete(id)
      await folded
    }
    await manager.whenStarted(ids[ROUNDS] as string)
    await collect()

    // then - the run is still alive, and nothing it folded is still reachable through it
    expect(manager.reachableSettlements()).toBe(0)
    manager.complete(ids[ROUNDS] as string)
    expect((await done).status).toBe("completed")
  })

  test("#given a sibling child that keeps running #when the settle loop folds the other children one by one #then the running sibling holds none of them", async () => {
    // given
    const ids = Array.from({ length: ROUNDS }, (_, index) => `n${index}`)
    const manager = new TrackedSettlements()
    const { scheduler } = frontierFixture(
      definition([node("slow"), ...ids.map((id, index) => node(id, index === 0 ? [] : [ids[index - 1] as string]))]),
      manager,
    )
    const done = scheduler.run()
    await manager.whenStarted("slow")

    // when
    for (const id of ids) {
      await manager.whenStarted(id)
      const folded = whenNodeState(scheduler, id, "completed")
      manager.complete(id)
      await folded
    }
    await collect()

    // then
    expect(manager.reachableSettlements()).toBe(0)
    manager.complete("slow")
    expect((await done).status).toBe("completed")
  })

  test("#given a suspended scheduler and a sibling that keeps running #when its other children settle after the suspension #then none of their settlements is kept", async () => {
    // given
    const ids = Array.from({ length: ROUNDS }, (_, index) => `n${index}`)
    const manager = new TrackedSettlements()
    const { scheduler, events, store } = frontierFixture(
      definition([node("slow"), ...ids.map((id) => node(id))]),
      manager,
    )
    const done = scheduler.run()
    for (const id of ["slow", ...ids]) await whenNodeState(scheduler, id, "running")

    // when
    await scheduler.suspend()
    await done
    const suspendedEvents = events()
    await completeAll(manager, ids)
    const peerManager = new FrontierFakeManager()
    const peer = frontierFixture(definition([node("peer")]), peerManager, { runId: "run-peer" as DagRunId, store })
    const peerDone = peer.scheduler.run()
    await peerManager.whenStarted("peer")
    peerManager.complete("peer")
    expect((await peerDone).status).toBe("completed")

    // then
    expect(events()).toEqual(suspendedEvents)
    expect(manager.settledCopies).toHaveLength(ROUNDS)
    await collect()
    expect(manager.reachableSettlements()).toBe(0)
    expect(scheduler.snapshot().nodes.find((entry) => String(entry.id) === "slow")?.state).toBe("running")
  })

  test("#given a parked denial and a running child #when the child settles and its residency wake fires in the same tick #then the child is folded before the freed slot is re-probed", async () => {
    // given - one resident slot: "a" holds it, "b" is denied and parked, "c" depends on "a"
    const manager = new FrontierFakeManager({ residencyLimit: 1 })
    const { scheduler, events } = frontierFixture(definition([node("a"), node("b"), node("c", ["a"])]), manager)
    const done = scheduler.run()
    await manager.whenStarted("a")
    await manager.whenDenied("b")
    const aCompleted = whenNodeTransition(scheduler, "a", (event) => event.to === "completed")
    const bRunning = whenNodeState(scheduler, "b", "running")

    // when - FrontierFakeManager.complete resolves the child and fires the session residency wake together
    manager.complete("a")
    await aCompleted
    await bRunning

    // then - "a" was folded before the residency wake re-probed the parked denial
    const order = events().flatMap((event) =>
      event.type === "dag.node.transitioned" && (event.to === "completed" || event.to === "running")
        ? [`${String(event.nodeId)}:${event.to}`]
        : [],
    )
    expect(order.slice(0, 3)).toEqual(["a:running", "a:completed", "b:running"])
    manager.complete("b")
    await manager.whenStarted("c")
    manager.complete("c")
    expect((await done).status).toBe("completed")
  })
})
