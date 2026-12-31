import { join } from "node:path"

import { maybeKillAt, type ReservedRun } from "@oh-my-opencode/memory-core"

import { emitMemoryReceipt, runOutcomeReceipt } from "../receipts-port"
import { ensureReflectionCompletion, readReflectionCompletion } from "./completion"
import { classifyReflectionFailure } from "./failure-policy"
import { readReflectionHealth } from "./health"
import { readRunJson, updateRunLedger, writeRunJsonAtomic } from "./run-artifacts"
import type {
  DurableFinalizationDecision,
  ReservationRunResult,
  RunFinalizationContext,
} from "./run-finalization-types"
import { readFinalizationLedger, type ReservationRunLedger } from "./reservation-run-ledger"

export async function readFinalizationActive(context: RunFinalizationContext): Promise<ReservedRun | undefined> {
  return context.observedReservation === undefined
    ? (await context.reservation.readState()).active
    : context.observedReservation.active
}

export async function settleReservationRun(
  context: RunFinalizationContext,
  runDir: string,
  inputLedger: ReservationRunLedger,
  decision: DurableFinalizationDecision,
): Promise<ReservationRunResult> {
  const ledgerPath = join(runDir, "ledger.json")
  const current = await readFinalizationLedger(runDir, inputLedger)
  const finalizedAt = current.finalizedAt ?? new Date(context.now()).toISOString()
  const droppedCount = decision.droppedCount ?? current.droppedCount
  const dropReason = decision.dropReason ?? current.dropReason
  const allEntriesDropped = decision.outcome === "no_changes" && (droppedCount ?? 0) > 0
  const discarded = decision.reason === "stale_dream"
  await updateRunLedger(ledgerPath, {
    finalizeOutcome: decision.outcome,
    ...(decision.reason === undefined ? {} : { finalizeReason: decision.reason }),
    ...(decision.detail === undefined ? {} : { finalizeDetail: decision.detail }),
    ...(decision.integrationSha === undefined ? {} : { integrationSha: decision.integrationSha }),
    finalizedAt,
  })

  const active = await readFinalizationActive(context)
  const completionsDir = join(context.identity.paths.reflection, "completions")
  const existing = await readReflectionCompletion(completionsDir, current.runId)
  const category = current.category ?? existing?.category
  const conversationIds =
    current.conversationIds ??
    (active?.runId === current.runId ? active.request.conversationIds : undefined) ??
    existing?.conversationIds ??
    (await readLegacyConversationIds(runDir))
  if (category === undefined || conversationIds === undefined) {
    throw new Error(`Reflection completion identity unavailable for ${current.runId}`)
  }
  let launch
  let park
  if (active?.runId === current.runId) {
    const failure = classifyReflectionFailure(decision)
    // The commit the notes stand at after a dream that left some as they were: the next automatic one waits for a change.
    const held =
      decision.dropReason === "lost_text" ? { notesPutBackAt: decision.integrationSha ?? current.baseSha } : undefined
    const transition = await context.reservation.complete(current.runId, decision.outcome, {
      expectedActive: active,
      ...(discarded
        ? { discarded }
        : allEntriesDropped
          ? { allEntriesDropped, ...held }
          : failure === undefined
            ? held
            : { failure }),
    })
    if (transition.launch !== undefined) context.launch?.(transition.launch)
    launch = transition.launch
    park = transition.park
  }

  // A durable record is the authority for its run id. Rebuilding one from the ledger folds in
  // launch-dependent values (the current failure streak, `now()` when the ledger lacks a
  // finalizedAt), so a replayed settlement can never reproduce it byte for byte; comparing
  // would throw before final.json lands and the reconcile pass would replay this directory
  // on every launch (#8437). Adopt it and finish the terminal artifacts instead.
  const healthBefore = existing === null ? await readReflectionHealth(completionsDir) : undefined
  const completion =
    existing ??
    (await ensureReflectionCompletion(completionsDir, {
      schemaVersion: 1,
      runId: current.runId,
      identity: context.identity.id,
      category,
      ...(current.model === undefined ? {} : { model: current.model }),
      ...(current.thinking === undefined ? {} : { thinking: current.thinking }),
      conversationIds,
      trigger: current.trigger,
      ...(current.origin === undefined ? {} : { origin: current.origin }),
      outcome: decision.outcome,
      ...(decision.reason === undefined ? {} : { reason: decision.reason }),
      ...(decision.detail === undefined ? {} : { detail: decision.detail }),
      startedAt: current.startedAt,
      finishedAt: finalizedAt,
      durationMs: Math.max(0, Date.parse(finalizedAt) - Date.parse(current.startedAt)),
      ...(decision.outcome === "merged" && decision.integrationSha !== undefined
        ? { mergedCommitSha: decision.integrationSha }
        : {}),
      ...(current.validatedChangedPaths === undefined ? {} : { filesChanged: current.validatedChangedPaths.length }),
      ...(droppedCount === undefined ? {} : { droppedCount }),
      ...(dropReason === undefined ? {} : { dropReason }),
      consecutiveFailures:
        allEntriesDropped || discarded
          ? (healthBefore?.streak ?? 0)
          : decision.outcome === "failed"
            ? (healthBefore?.streak ?? 0) + 1
            : 0,
      ...(current.launcher === undefined ? {} : { launcher: current.launcher }),
      delivery: { status: "pending" },
    }))
  await updateRunLedger(ledgerPath, { finalizePhase: "settled" })
  await writeRunJsonAtomic(join(runDir, "final.json"), {
    version: 1,
    runId: current.runId,
    outcome: decision.outcome,
    finishedAt: finalizedAt,
    generation: current.startedAt,
    ...(decision.integrationSha === undefined ? {} : { integrationSha: decision.integrationSha }),
    ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    ...(decision.recoveredFromWorktree === true ? { recoveredFromWorktree: true } : {}),
  })
  maybeKillAt("before-receipt")
  await emitMemoryReceipt(
    context.identity.paths.runtime,
    runOutcomeReceipt(current, decision.outcome, decision),
    context.receipts,
    context.warn,
  )
  return {
    runId: current.runId,
    outcome: decision.outcome,
    ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    ...(decision.detail === undefined ? {} : { detail: decision.detail }),
    completion,
    ...(launch === undefined ? {} : { launch }),
    ...(park === undefined ? {} : { park }),
  }
}

async function readLegacyConversationIds(runDir: string): Promise<readonly string[] | undefined> {
  try {
    const payload = await readRunJson<Record<string, unknown>>(join(runDir, "transcript-payload.json"))
    const request = payload.request
    if (request === null || typeof request !== "object" || Array.isArray(request)) return undefined
    const ids = (request as Record<string, unknown>).conversationIds
    return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : undefined
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}
