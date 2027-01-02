import type { ReservationRunLedger } from "./reservation-run-ledger"
import type { ReservationRunResult, RunFinalizationContext } from "./run-finalization-types"
import type { ReflectionRunResult } from "./runner-types"

/** A finished dream that waits, reserved, for a setting that cannot be read; a later session settles it. */
export class DreamFinalizationHeldError extends Error {
  constructor(readonly runId: string) {
    super(`Dream ${runId} waits until memory.dream.enabled can be read`)
    this.name = "DreamFinalizationHeldError"
  }
}

export function requireFinalizedResult(
  result: ReservationRunResult | undefined,
  context: RunFinalizationContext,
  ledger: ReservationRunLedger,
): ReflectionRunResult {
  if (result === undefined) {
    if (context.automaticDream?.disabled(ledger) === "hold") throw new DreamFinalizationHeldError(ledger.runId)
    throw new Error("Reflection finalization claim is busy")
  }
  if (result.outcome === "abandoned_unknown" || result.completion === undefined) {
    throw new Error(`Reflection finalization did not publish completion for ${result.runId}`)
  }
  return {
    runId: result.runId,
    outcome: result.outcome,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.detail === undefined ? {} : { detail: result.detail }),
    completion: result.completion,
    ...(result.launch === undefined ? {} : { launch: result.launch }),
    ...(result.park === undefined ? {} : { park: result.park }),
  }
}
