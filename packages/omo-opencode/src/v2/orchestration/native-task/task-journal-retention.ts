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
  readonly releases: Pick<ReleasedControlJournal, "taskIDs" | "forget">
  readonly completions?: CompletionIntentRetention
  held(taskId: string): boolean
}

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
 * deletes the journal rows of every task whose record is gone for good: no record, no tombstone, no
 * in-memory custody here and no completion intent that still owes its delivery. Journal ids are read
 * BEFORE the record check: a record is written before any journal row of its task and task ids are
 * never reused, so a missing record cannot belong to a task that is still being created. The same pass
 * reclaims rows that a crash between the expunge and this pass, or an earlier build, left behind.
 */
export function createTaskJournalRetention(ports: TaskJournalRetentionPorts) {
  let running: Promise<void> | undefined
  let again = false
  let closed = false

  async function pass(compact: boolean): Promise<TaskJournalReclaim> {
    const intents = ports.completions?.taskIDs()
    const candidates = new Set([
      ...ports.children.taskIDs(),
      ...ports.observations.taskIDs(),
      ...ports.releases.taskIDs(),
      ...(intents?.settled ?? []),
    ])
    const reclaimed: string[] = [],
      retained: string[] = []
    for (const taskId of [...candidates].sort()) {
      if (!TASK_ID.test(taskId) || intents?.unsettled.has(taskId) || ports.held(taskId)) continue
      if (recordPresent(ports.stateDir, taskId)) continue
      if (!(await ports.children.expungeTask(taskId))) {
        retained.push(taskId)
        continue
      }
      ports.observations.forgetTask(taskId)
      ports.releases.forget(taskId)
      reclaimed.push(taskId)
    }
    const gone = new Set(reclaimed)
    const forgotten = ports.completions?.forgetSettled((taskId) => gone.has(taskId)) ?? 0
    return { reclaimed, retained, intents: forgotten, compacted: compact && ports.observations.compact() }
  }

  async function drain(): Promise<void> {
    do {
      again = false
      try {
        await pass(false)
      } catch (error) {
        log("V2 task journal retention pass failed; the next expunge or runtime start retries", {
          stateDir: ports.stateDir,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    } while (again && !closed)
  }

  return {
    async reclaim(): Promise<TaskJournalReclaim | undefined> {
      await running
      try {
        return await pass(true)
      } catch (error) {
        log("V2 task journal startup retention failed; the next expunge or runtime start retries", {
          stateDir: ports.stateDir,
          error: error instanceof Error ? error.message : String(error),
        })
        return undefined
      }
    },
    schedule(): void {
      if (closed) return
      if (running) {
        again = true
        return
      }
      running = drain().finally(() => {
        running = undefined
      })
    },
    async close(): Promise<void> {
      closed = true
      await running
    },
  }
}

export function notifyRecordRemoval(store: TaskRecordStore, onGone: () => void): TaskRecordStore {
  const remove: TaskRecordStore["remove"] = (taskId) => {
    store.remove(taskId)
    onGone()
  }
  const completeExpunge: TaskRecordStore["completeExpunge"] = (taskId, owner) => {
    const deleted = store.completeExpunge(taskId, owner)
    if (deleted) onGone()
    return deleted
  }
  // Every other member is read from the backing store at call time, so a replaced method stays in effect.
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property === "remove") return remove
      if (property === "completeExpunge") return completeExpunge
      return Reflect.get(target, property, receiver)
    },
  })
}
