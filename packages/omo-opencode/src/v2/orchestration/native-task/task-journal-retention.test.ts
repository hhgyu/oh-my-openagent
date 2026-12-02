import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTaskRecord } from "@oh-my-opencode/senpi-task"
import { createTaskRecordStore, type TaskRecordStore } from "@oh-my-opencode/senpi-task/manager-kernel"
import { openChildJournal } from "../../host/child-journal"
import { openCompletionIntentJournal } from "../../host/completion-intent-journal"
import { openOwnedChildObservationStore } from "../../host/owned-child-observation-store"
import { openReleasedControlJournal } from "../../host/released-control-journal"
import type { ChildRecord } from "../../host/session-backend"
import { createTaskJournalRetention, notifyRecordRemoval } from "./task-journal-retention"

function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected value to be defined")
  return value
}
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture(
  held: ReadonlySet<string> = new Set(),
  probeOwner?: Parameters<typeof openChildJournal>[0]["probeOwner"],
) {
  const dir = mkdtempSync(join(tmpdir(), "omo-task-journal-retention-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const store = createTaskRecordStore({ project_dir: dir, task: { state_dir: dir } })
  cleanups.push(() => store.close())
  const children = await openChildJournal({ path: join(dir, "owned-children.sqlite"), probeOwner })
  cleanups.push(() => children.close())
  const observations = openOwnedChildObservationStore({ path: join(dir, "owned-observations.sqlite") })
  cleanups.push(() => observations.close())
  const releases = openReleasedControlJournal({ path: join(dir, "owned-releases.sqlite"), namespace: "unit" })
  cleanups.push(() => releases.close())
  const completions = await openCompletionIntentJournal({
    path: join(dir, "owned-completions.sqlite"),
    namespace: "unit",
    ownerIdentity: { pid: 333, start: "unit-owner" },
  })
  cleanups.push(() => completions.close())
  const retention = createTaskJournalRetention({
    stateDir: store.stateDir,
    children,
    observations,
    releases,
    completions,
    held: (taskId) => held.has(taskId),
  })
  cleanups.push(() => retention.close())

  async function journaled(
    taskId: string,
    journal: Awaited<ReturnType<typeof openChildJournal>> = children,
    session = `ses_${taskId}`,
  ) {
    const key = `${taskId}:0`
    const row: ChildRecord = {
      key,
      owner: journal.owner,
      revision: 0,
      locator: {
        format: 1,
        backendID: "host",
        location: dir,
        hostVersion: "2.4.3",
        parentID: "parent" as never,
        sessionID: session as never,
        generation: 1,
      },
      phase: "accepted",
      admission: "accepted",
      receipts: {},
    }
    await journal.claim(key, journal.owner, row)
    observations.bind({ key, locator: row.locator, guard: () => {} }).append({ kind: "stop", id: `stop:${session}` })
    releases.record({ taskID: taskId, identity: `identity:${session}`, revision: 0, kind: "released" })
  }
  async function rows(taskId: string) {
    return {
      child: (await children.read(`${taskId}:0`)) !== undefined,
      observed: observations.bindings().some((binding) => binding.taskId === taskId),
      released: releases.read(taskId) !== undefined,
    }
  }
  function saved(taskId?: string): string {
    const record = createTaskRecord({
      parent_session_id: "parent",
      root_session_id: "parent",
      depth: 1,
      execution_mode: "in-process",
      model: "qa/model",
      notify_on_terminal: false,
    })
    const stored = taskId === undefined ? record : { ...record, task_id: taskId }
    store.save(stored)
    return stored.task_id
  }
  return { dir, store, children, observations, releases, completions, retention, journaled, rows, saved }
}

const present = { child: true, observed: true, released: true }
const absent = { child: false, observed: false, released: false }

test("a startup pass reclaims the journal rows of tasks whose record is gone and keeps every live task's rows", async () => {
  // given rows of a stored task, of tasks an earlier build expunged, and of gone tasks still held here or owed a delivery
  const f = await fixture(new Set(["st_heldhere"]))
  const live = f.saved()
  for (const taskId of [live, "st_orphan1", "st_orphan2", "st_heldhere", "st_owed"]) await f.journaled(taskId)
  f.completions.insertQueued({
    intentID: "owed",
    receiver: {
      backendID: "opencode",
      directory: "/unit",
      hostVersion: "2.4.3",
      sessionID: "parent",
      rootSessionID: "parent",
      leaseGeneration: 1,
      registryGeneration: 1,
    },
    sources: [
      {
        taskId: "st_owed",
        nativeEpoch: 0,
        parentSessionId: "parent",
        rootSessionId: "parent",
        createdAt: "2026-12-02T00:00:00Z",
        provenance: {},
      },
    ],
    message: { content: "owed" },
  })

  // when the runtime starts
  const result = await f.retention.reclaim()

  // then only the orphaned tasks lost their rows
  expect(result?.reclaimed).toEqual(["st_orphan1", "st_orphan2"])
  expect(await f.rows("st_orphan1")).toEqual(absent)
  expect(await f.rows("st_orphan2")).toEqual(absent)
  expect(await f.rows(live)).toEqual(present)
  expect(await f.rows("st_heldhere")).toEqual(present)
  expect(await f.rows("st_owed")).toEqual(present)
})

test("the TTL expunge's tombstone keeps a task's rows and its completed expunge removes them", async () => {
  // given a stored task with journal rows and the record store every task path uses
  const f = await fixture()
  const taskId = f.saved(),
    kept = f.saved()
  await f.journaled(taskId)
  await f.journaled(kept)
  const store: TaskRecordStore = notifyRecordRemoval(f.store, () => f.retention.schedule())
  const owner = { pid: process.pid, token: "unit-sweep" }

  // when phase 1 tombstones the record
  expect(store.tombstoneIfExpired(taskId, () => false, owner).kind).toBe("tombstoned")
  await f.retention.reclaim()

  // then the committed tombstone still keeps the rows
  expect(await f.rows(taskId)).toEqual(present)

  // when phase 2 completes the expunge
  expect(store.completeExpunge(taskId, owner)).toBe(true)
  await f.retention.close()

  // then the task's rows follow its record and the other task's rows stay
  expect(await f.rows(taskId)).toEqual(absent)
  expect(await f.rows(kept)).toEqual(present)
})

function deliver(
  journal: Awaited<ReturnType<typeof openCompletionIntentJournal>>,
  intentID: string,
  taskId: string,
  createdAt: string,
) {
  const queued = journal.insertQueued({
    intentID,
    receiver: {
      backendID: "opencode",
      directory: "/unit",
      hostVersion: "2.4.3",
      sessionID: "parent",
      rootSessionID: "parent",
      leaseGeneration: 1,
      registryGeneration: 1,
    },
    sources: [
      { taskId, nativeEpoch: 0, parentSessionId: "parent", rootSessionId: "parent", createdAt, provenance: {} },
    ],
    message: { content: intentID },
  })
  const dispatching = { ...queued, revision: queued.revision + 1, phase: "dispatching" as const }
  journal.writeSync(queued, dispatching)
  const accepted = {
    ...dispatching,
    revision: dispatching.revision + 1,
    phase: "accepted" as const,
    acceptance: { kind: "prompt" as const, id: `ack-${intentID}`, sessionID: "parent" },
  }
  journal.writeSync(dispatching, accepted)
  const settled = { ...accepted, revision: accepted.revision + 1, bookkeeping: "complete" as const }
  journal.writeSync(accepted, settled)
  return settled
}

test("a task that reuses a reclaimed id during the pass keeps its record, custody, observations, receipt and delivery", async () => {
  // given an expunged task A with a delivered intent, and a task B whose custody another live runtime holds
  let reuse: (() => Promise<void>) | undefined
  const f = await fixture(new Set(), async () => {
    const run = reuse
    reuse = undefined
    await run?.()
    return "alive"
  })
  const other = await openChildJournal({ path: join(f.dir, "owned-children.sqlite") })
  cleanups.push(() => other.close())
  const reused = "st_0000aa01",
    foreign = "st_0000aa02"
  await f.journaled(reused)
  const old = deliver(f.completions, "old-delivery", reused, "2026-12-01T00:00:00Z")
  await f.journaled(foreign, other, "ses_foreign")
  let fresh: ReturnType<typeof deliver> | undefined
  reuse = async () => {
    f.saved(reused)
    await f.journaled(reused, other, "ses_new")
    fresh = deliver(f.completions, "new-delivery", reused, "2026-12-03T00:00:00Z")
  }

  // when the pass reclaims A and, while it probes B's live owner, a new task takes A's id and delivers
  const result = await f.retention.reclaim()

  // then A's old custody went first, and everything of the new task under the same id survives
  expect(result?.reclaimed).toEqual([reused])
  expect(result?.retained).toEqual([foreign])
  expect(f.store.load(reused)?.task_id).toBe(reused)
  expect((await f.children.read(`${reused}:0`))?.locator.sessionID).toBe("ses_new" as never)
  expect(f.observations.bindings().filter((binding) => binding.taskId === reused)).toHaveLength(1)
  expect(f.releases.read(reused)?.identity).toBe("identity:ses_new")
  const delivered = defined(fresh)
  expect(f.completions.read(delivered.intentID)?.bookkeeping).toBe("complete")
  expect(f.completions.findBySource(defined(delivered.sources[0]))?.intentID).toBe(delivered.intentID)
  // A's old delivery names an id that has a record again, so it waits for that record to go too.
  expect(f.completions.read(old.intentID)?.phase).toBe("accepted")
})
