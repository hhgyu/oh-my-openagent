import { log } from "@oh-my-opencode/utils"

import type { ManagedChildHandle } from "../manager/child-handle"
import { buildRevived } from "./engine-policy"
import type { SteeringPort } from "./types"

/**
 * Stamps the run a message was accepted into, which is what keeps a refusal of that run's first message from
 * taking the run back. When the refusal got there first, the message opens the run again.
 * Returns the epoch the message runs in, or undefined when no slot was left to track it.
 */
export function recordAcceptedSend(
  port: SteeringPort,
  taskId: string,
  runEpoch: number,
  handle: ManagedChildHandle,
): number | undefined {
  let takenBack = false
  port.store.mutate(taskId, (record) => {
    takenBack =
      record.notification.run_epoch < runEpoch &&
      (record.burnt_epoch ?? 0) >= runEpoch &&
      record.status !== "running" &&
      record.residency_state === "resident" &&
      record.killed !== true &&
      port.liveHandle(taskId) === handle
    return record.notification.run_epoch === runEpoch ? { ...record, accepted_send_epoch: runEpoch } : record
  })
  if (!takenBack) return runEpoch
  const reservation = port.reserveForRevive(taskId)
  if (!reservation.ok) {
    void handle
      .abort()
      .catch((error: unknown) => log("senpi-task untracked turn abort failed", { taskId, error: String(error) }))
    return undefined
  }
  const reopened = port.store.mutate(taskId, (record) => buildRevived(record, new Date(port.now()).toISOString()))
  if (reopened === null) {
    reservation.release()
    return undefined
  }
  const epoch = reopened.notification.run_epoch
  port.store.appendEvent(taskId, { type: "revived", payload: { run_epoch: epoch } })
  reservation.commit()
  return epoch
}
