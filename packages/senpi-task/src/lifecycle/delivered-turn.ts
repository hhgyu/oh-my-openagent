import { readInputReceipt } from "../runners/rpc-host/input-receipt"
import type { TaskRecord } from "../state"
import type { LifecycleContext } from "./context"
import { isFallbackHandoff } from "./fallback-handoff"
import { isUnpromptedTranscript, newestSessionPath } from "./session-path"

// Every input's id is stored before it is written, so one from this run means its first prompt was on the way.
export function sentFirstPrompt(record: TaskRecord): boolean {
  return record.last_effect_id?.startsWith(`${record.task_id}:${record.notification.run_epoch}:`) === true
}

/**
 * The transcript showing that an unconfirmed start did arrive. Read it right before ending such a start:
 * the old child can write its turn during any await before that.
 */
export async function deliveredTranscript(
  context: Pick<LifecycleContext, "store">,
  record: TaskRecord,
): Promise<string | undefined> {
  const path = newestSessionPath(context, record.task_id)
  if (path === undefined || isUnpromptedTranscript(path)) return undefined
  // A handoff's older transcript is the failed rung's: only the sent input's receipt names the new rung's.
  if (isFallbackHandoff(record) && (await readInputReceipt(path, record.last_effect_id ?? "")) === undefined)
    return undefined
  return path
}
