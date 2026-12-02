import { existsSync } from "node:fs"
import { join } from "node:path"
import { log } from "@oh-my-opencode/utils"
import type { TaskRecordStore } from "@oh-my-opencode/senpi-task/manager-kernel"
import type { ChildJournalRetention } from "../../host/child-journal"
import type { CompletionIntentRetention } from "../../host/completion-intent-journal"
import type { OwnedChildObservationRetention } from "../../host/owned-child-observation-store"
import type { ReleasedControlJournal } from "../../host/released-control-journal"

const TASK_ID = /^st_[0-9a-z]+$/

export interface TaskJournalRetentionPorts {
  readonly stateDir: string
  readonly children: ChildJournalRetention
  readonly observations: OwnedChildObservationRetention
  readonly releases: Pick<ReleasedControlJournal, "rows" | "forgetExact">
  readonly completions?: CompletionIntentRetention
  held(taskId: string): boolean
  readonly healIntervalMs?: number
  readonly now?: () => number
}

const DEFAULT_HEAL_INTERVAL_MS = 600_000

export interface TaskJournalReclaim {
  readonly reclaimed: readonly string[]
  readonly retained: readonly string[]
  readonly intents: number
  readonly compacted: boolean
}

/** Rename-safe: the TTL tombstone and its restore are single renames between these two names, so
 * reading the record, the tombstone and the record again cannot miss a task that one rename moves. */
function recordPresent(stateDir: string, taskId: string): boolean {
  const record = join(stateDir, "tasks", `${taskId}.json`)
  return existsSync(record) || existsSync(`${record}.expunging`) || existsSync(record)
}

/**
 * The V2 journals keep per-task rows beside the senpi-task record store (custody, observations, release
 * receipts, completion intents). The record store's TTL expunge deletes only its own files, so this pass
 * deletes the journal rows of every task whose record is gone: no record, no tombstone, no live control
 * here and no completion intent that still owes its delivery. A record is written before any journal
 * row of its task, so a task still being created has a record and is skipped. Task ids are only
 * monotonic per process, so a later task can reuse an expunged id; every delete is therefore bound to
 * the row the pass listed and rechecks the record in its own transaction (see `pass`). The same pass
 * reclaims rows that a crash between the expunge and this pass, or an earlier build, left.
 */
export function createTaskJournalRetention(ports: TaskJournalRetentionPorts) {
  let running: Promise<void> | undefined
  let again = false
  let closed = false
  const now = ports.now ?? Date.now
  const healIntervalMs = ports.healIntervalMs ?? DEFAULT_HEAL_INTERVAL_MS
  let lastPass = now()

  async function pass(compact: boolean): Promise<TaskJournalReclaim> {
    // The inventory is read once, before any record check. Each later delete is bound to the exact row it
    // listed (binding token, receipt body, intent id and sources) and rechecks the record inside its own
    // transaction, so a row written for a reused task id after this point is never touched.
    const intents = ports.completions?.taskIDs()
    const bindings = ports.observations.bindings()
    const receipts = new Map(ports.releases.rows().map((row) => [row.taskID, row.body]))
    const candidates = new Set([
      ...ports.children.taskIDs(),
      ...bindings.map((binding) => binding.taskId),
      ...receipts.keys(),
      ...[...(intents?.settled.values() ?? [])].flat(),
    ])
    const reclaimed = new Set<string>(),
      retained: string[] = []
    const gone = (taskId: string) => !recordPresent(ports.stateDir, taskId)
    for (const taskId of [...candidates].sort()) {
      if (!TASK_ID.test(taskId) || intents?.unsettled.has(taskId) || ports.held(taskId) || !gone(taskId)) continue
      const confirm = () => !ports.held(taskId) && gone(taskId)
      if (!(await ports.children.expungeTask(taskId, confirm))) {
        retained.push(taskId)
        continue
      }
      ports.observations.forgetBindings(
        bindings.filter((binding) => binding.taskId === taskId),
        confirm,
      )
      const receipt = receipts.get(taskId)
      if (receipt !== undefined) ports.releases.forgetExact(taskId, receipt, confirm)
      reclaimed.add(taskId)
    }
    const owed = new Map(
      [...(intents?.settled ?? [])].filter(([, tasks]) => tasks.every((taskId) => reclaimed.has(taskId))),
    )
    const forgotten = ports.completions?.forgetSettled(owed, (taskId) => !ports.held(taskId) && gone(taskId)) ?? 0
    return {
      reclaimed: [...reclaimed],
      retained,
      intents: forgotten,
      compacted: compact && ports.observations.compact(),
    }
  }

  function schedule(): void {
    if (closed) return
    again = true
    running ??= drain()
  }

  async function drain(): Promise<void> {
    while (again && !closed) {
      again = false
      try {
        await pass(false)
      } catch (error) {
        log("V2 task journal retention pass failed; the next sweep, expunge or runtime start retries", {
          stateDir: ports.stateDir,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      lastPass = now()
    }
    // The last `again` check and this release are one synchronous step: a schedule() that lands any time
    // before it is consumed by the loop, and one after it starts a new drain.
    running = undefined
  }

  return {
    async reclaim(): Promise<TaskJournalReclaim | undefined> {
      await running
      try {
        return await pass(true)
      } catch (error) {
        log("V2 task journal startup retention failed; the next sweep, expunge or runtime start retries", {
          stateDir: ports.stateDir,
          error: error instanceof Error ? error.message : String(error),
        })
        return undefined
      } finally {
        lastPass = now()
      }
    },
    schedule,
    /** A TTL sweep started: run a pass when none ran for `healIntervalMs`, so a lost trigger heals itself. */
    sweep(): void {
      if (!running && now() - lastPass >= healIntervalMs) schedule()
    },
    async close(): Promise<void> {
      closed = true
      await running
    },
  }
}

export function notifyRecordRemoval(
  store: TaskRecordStore,
  onGone: (taskId: string) => void,
  onSweep: () => void = () => {},
): TaskRecordStore {
  const listExpunging: TaskRecordStore["listExpunging"] = () => {
    onSweep()
    return store.listExpunging()
  }
  const remove: TaskRecordStore["remove"] = (taskId) => {
    store.remove(taskId)
    onGone(taskId)
  }
  const completeExpunge: TaskRecordStore["completeExpunge"] = (taskId, owner) => {
    const deleted = store.completeExpunge(taskId, owner)
    if (deleted) onGone(taskId)
    return deleted
  }
  // Every other member is read from the backing store at call time, so a replaced method stays in effect.
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property === "remove") return remove
      if (property === "completeExpunge") return completeExpunge
      if (property === "listExpunging") return listExpunging
      return Reflect.get(target, property, receiver)
    },
  })
}
