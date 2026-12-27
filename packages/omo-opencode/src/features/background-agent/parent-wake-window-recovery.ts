import { log } from "../../shared"
import type { PendingParentWake } from "./parent-wake-dedupe"
import type { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import type { ParentWakeSessionInspector } from "./parent-wake-session-inspector"

const MAX_NO_ASSISTANT_OUTPUT_RETRIES = 1

type ParentWakeWindowRecoveryInput = {
  readonly sessionID: string
  readonly wake: PendingParentWake
  readonly dispatchedTracker: ParentWakeDispatchedTracker
  readonly sessionInspector: ParentWakeSessionInspector
  readonly isParentActive: () => Promise<boolean>
  readonly requeueWake: (wake: PendingParentWake) => void
  readonly scheduleFlush: () => void
}

export async function handleDispatchedParentWakeWindowElapsed(input: ParentWakeWindowRecoveryInput): Promise<void> {
  const isStillTracked = () =>
    input.dispatchedTracker.getWake(input.sessionID)?.dispatchedAt === input.wake.dispatchedAt
  if (!isStillTracked()) {
    return
  }

  const consumed = await input.sessionInspector.hasAssistantOrToolOutputAfterDispatchedWake(input.sessionID, input.wake)
  const parentActive = !consumed && (await input.isParentActive())
  // Events handled during those reads may have cleared or replaced the wake.
  if (!isStillTracked()) {
    return
  }

  if (consumed) {
    input.dispatchedTracker.clearWake(input.sessionID)
    log("[background-agent] Cleared dispatched parent wake after observing assistant output:", {
      sessionID: input.sessionID,
    })
    return
  }

  if (parentActive) {
    input.dispatchedTracker.refreshWakeTimer(input.sessionID)
    return
  }

  const retryCount = input.wake.noAssistantOutputRetryCount ?? 0
  if (retryCount >= MAX_NO_ASSISTANT_OUTPUT_RETRIES) {
    input.dispatchedTracker.clearWake(input.sessionID)
    log("[background-agent] Stopped retrying parent wake after repeated no-output dispatch:", {
      sessionID: input.sessionID,
      retryCount,
    })
    return
  }

  input.dispatchedTracker.clearWake(input.sessionID)
  input.wake.noAssistantOutputRetryCount = retryCount + 1
  input.requeueWake(input.wake)
  input.scheduleFlush()
  log("[background-agent] Requeued dispatched parent wake after no assistant output:", {
    sessionID: input.sessionID,
    retryCount: input.wake.noAssistantOutputRetryCount,
  })
}

export function logParentWakeWindowRecoveryError(sessionID: string, error: unknown): void {
  const errorText = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  log("[background-agent] Failed to inspect dispatched parent wake after recovery window:", {
    sessionID,
    error: errorText,
  })
}

export function rescheduleParentWakeWindowRecoveryAfterError(
  sessionID: string,
  wake: PendingParentWake,
  dispatchedTracker: ParentWakeDispatchedTracker,
): void {
  const currentWake = dispatchedTracker.getWake(sessionID)
  if (!currentWake || currentWake.dispatchedAt !== wake.dispatchedAt) {
    return
  }
  dispatchedTracker.refreshWakeTimer(sessionID)
}
