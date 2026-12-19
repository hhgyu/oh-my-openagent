import { log } from "@oh-my-opencode/utils/logger"

import type { TaskRecord } from "../state"
import type { TaskRecordStore } from "../store"
import { describeRecordError, RecordDiagnostic, TaskRecordWriteError } from "../store/record-error"
import { isSameRun, launchRunOf } from "./launch-fence"

export function settledSpawnMessage(record: TaskRecord, current: TaskRecord | null | undefined): string {
  if (current) {
    if (!isSameRun(launchRunOf(record), current)) return "task ownership changed before launch"
    if (current.status === "cancelled") return "task was cancelled before launch"
    if (current.status === "error" && current.error_message) return current.error_message
    if (current.status !== "pending" && current.status !== "running") return `task was ${current.status} before launch`
  }
  return "Task start failed; the child state is uncertain."
}

export function logSpawnFailure(taskId: string, message: string): void {
  try {
    log("senpi-task spawn persistence failed", { taskId, error: message })
  } catch {
    // A diagnostic sink cannot determine the launch outcome.
    return
  }
}

export function spawnFailureMessage(error: unknown): string {
  const kind = error instanceof TaskRecordWriteError ? "spawn bookkeeping failed" : "unexpected spawn failure"
  return `${kind}: ${describeRecordError(error)}`
}

export function recordSpawnFailure(store: TaskRecordStore, record: TaskRecord, message: string): TaskRecord | null {
  logSpawnFailure(record.task_id, message)
  return store.markSpawnFailed(record, message)
}

export type SpawnRefusal = {
  readonly timestamp: string
  readonly message: string
  readonly cause?: unknown
}

export function persistSpawnRefusal(
  store: TaskRecordStore,
  record: TaskRecord,
  refusal: SpawnRefusal,
): { message: string; current: TaskRecord | null } {
  const { timestamp, message, cause } = refusal
  const run = launchRunOf(record)
  try {
    const started = store.transition(record.task_id, { type: "start", timestamp, expected_launch: run })
    if (!started.applied) throw new RecordDiagnostic("spawn bookkeeping failure transitions were not applied")
    const failed = store.transition(record.task_id, {
      type: "fail",
      expected_launch: run,
      timestamp,
      error_message: message,
    })
    if (!failed.applied) throw new RecordDiagnostic("spawn bookkeeping failure transitions were not applied")
    if (cause !== undefined) logSpawnFailure(record.task_id, message)
    return { message, current: failed.record }
  } catch (error) {
    const combined = `${message}; ${spawnFailureMessage(error)}`
    const current = recordSpawnFailure(store, record, combined)
    return { message: current ? settledSpawnMessage(record, current) : combined, current }
  }
}
