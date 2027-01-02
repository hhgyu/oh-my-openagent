import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import {
  cleanupReflectionWorktree,
  describeDroppedEntries,
  dropReasonOf,
  integrateValidatedReflection,
  maybeKillAt,
  pathsOutsideTarget,
  probeLegacyAutoRunReceipt,
  probeReflectionIntegration,
  preflightReflectionDescriptions,
  readDroppedTrailers,
  rememberObjectReads,
  validateCompletion,
  type ReflectionOutcome,
  type ValidatedReflectionTip,
} from "@oh-my-opencode/memory-core"

import { commitReflectionChildEdits, KEPT_WORKTREE_FILENAME } from "./child-edits-commit"
import { readRunTextTail, updateRunLedger, type RunOutcome } from "./run-artifacts"
import type { DurableFinalizationDecision, RunFinalizationContext } from "./run-finalization-types"
import { readFinalizationLedger, worktreeFromLedger, type ReservationRunLedger } from "./reservation-run-ledger"
import { withReflectionWriterLock } from "./reflection-writer-lock"
import { validateSystemBudget } from "./system-budget"

export async function validateRunTip(context: RunFinalizationContext, runDir: string, ledger: ReservationRunLedger) {
  const worktree = worktreeFromLedger(context.identity, ledger)
  await preflightReflectionDescriptions(worktree, ledger.baseSha, worktree.exec, context.warn)
  return validateCompletion(worktree, ledger.baseSha, worktree.exec, {
    kind: ledger.kind,
    beforeDrop: async (entries) => {
      // A rejected final entry leaves no Git trailer after the branch returns to base.
      await updateRunLedger(join(runDir, "ledger.json"), dropMetadata(entries, worktree.dir))
    },
  })
}

export async function resolveFinalizationDecision(
  context: RunFinalizationContext,
  runDir: string,
  inputLedger: ReservationRunLedger,
  child: RunOutcome,
): Promise<DurableFinalizationDecision | undefined> {
  const ledgerPath = join(runDir, "ledger.json")
  let ledger = await readFinalizationLedger(runDir, inputLedger)
  if (child.runId !== ledger.runId) {
    throw new Error("Finalization run id changed")
  }
  const succeeded = !child.timedOut && child.childExit.code === 0 && child.childExit.signal === null
  if (!succeeded) {
    const detail = (await readRunTextTail(join(runDir, "child-stderr.log"), 64 * 1024)).trim() || undefined
    const decision: DurableFinalizationDecision = {
      outcome: child.timedOut ? "timed_out" : "failed",
      reason: child.timedOut ? "deadline_exceeded" : "child_exit",
      ...(detail === undefined ? {} : { detail }),
    }
    await checkpointDecision(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  const checkpointed = decisionFromLedger(ledger)
  if (checkpointed !== undefined) {
    await cleanupAndRecord(context, ledger, runDir)
    return checkpointed
  }

  const recorded = worktreeFromLedger(context.identity, ledger)
  // The steps of one pass ask for the same tree listings and diffs: each is read once.
  const worktree = { ...recorded, exec: rememberObjectReads(recorded.exec) }
  let validated = validatedFromLedger(ledger)
  const mode = ledger.mergePolicy === "auto" ? "auto" : "integration"
  const finishIfPublished = async () => {
    if (validated === undefined || validated.tipSha === ledger.baseSha) return undefined
    const probe = await probeReflectionIntegration(worktree, {
      mode,
      runId: ledger.runId,
      validatedTipSha: validated.tipSha,
    })
    if (probe.status !== "integrated") return undefined
    // Only the integration receipt names the commit this run produced; without it there is nothing to measure.
    const budget =
      probe.evidence === "receipt"
        ? await validateSystemBudget(context, ledger, worktree, {
            revision: probe.integrationSha,
            validatedTipSha: validated.tipSha,
            finishedAt: child.finishedAt,
          })
        : {}
    // The parent shares the validated commit even after the child worktree is removed.
    const dropped =
      ledger.droppedCount === undefined
        ? await readDroppedTrailers(worktree.exec, worktree.parent.dir, ledger.baseSha, validated.tipSha)
        : []
    const decision = {
      outcome: "merged" as const,
      integrationSha: probe.integrationSha,
      ...dropMetadata(dropped, worktree.dir),
      ...ledgerDrop(ledger),
      ...budget,
    }
    await checkpointIntegrated(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  const discard = async () => {
    const decision = { outcome: "no_changes" as const, reason: "stale_dream" }
    // Dropped whole: a note an earlier check put back is not reported as left either.
    await updateRunLedger(ledgerPath, { droppedCount: undefined, dropReason: undefined })
    await checkpointDecision(ledgerPath, decision)
    context.automaticDream?.logDisabled(ledger.runId)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  // With dreams off, only what already landed is finished: nothing more is validated or merged.
  const disabled = context.automaticDream?.disabled(ledger)
  if (disabled === "hold") return undefined
  if (disabled && validated !== undefined) return (await finishIfPublished()) ?? discard()
  // A dream is checked again after a checkpoint: a version without the lost-text rule may have written it.
  if (!disabled && (validated === undefined || ledger.kind === "dream") && existsSync(worktree.dir)) {
    if (validated === undefined) {
      const committed = await commitReflectionChildEdits(worktree, {
        runDir,
        agentId: context.identity.id,
        kind: ledger.kind === "dream" ? "dream" : "reflection",
      })
      if (committed.status === "failed") {
        const decision = { outcome: "failed" as const, reason: "completion_validation", detail: committed.detail }
        await checkpointDecision(ledgerPath, decision)
        await cleanupAndRecord(context, ledger, runDir)
        return decision
      }
    }
    const validation = await validateRunTip(context, runDir, ledger)
    const dropped = "dropped" in validation ? (validation.dropped ?? []) : []
    // A failing validation carries no dropped list, but its drops were already recorded in the ledger.
    const drop =
      dropped.length > 0
        ? dropMetadata(dropped, worktree.dir)
        : ledgerDrop(await readFinalizationLedger(runDir, ledger))
    if (validation.status === "valid") {
      maybeKillAt("after-validate")
      if (ledger.targetDoc !== undefined && pathsOutsideTarget(validation, [ledger.targetDoc]).length > 0) {
        const decision = {
          outcome: "failed" as const,
          reason: "invalid_target",
          detail: "Dream changed paths outside targetDoc",
          ...drop,
        }
        await checkpointDecision(ledgerPath, decision)
        await cleanupAndRecord(context, ledger, runDir)
        return decision
      }
      validated = { tipSha: validation.tipSha, changedPaths: validation.changedPaths }
      await updateRunLedger(ledgerPath, {
        finalizePhase: "validated",
        validatedTipSha: validated.tipSha,
        validatedChangedPaths: validated.changedPaths,
        ...drop,
      })
    } else if (validation.status === "no_changes") {
      // Asked again before this settles: it would consume the journal and record what was put back.
      const stopped = context.automaticDream?.disabled(ledger)
      if (stopped === "hold") return undefined
      if (stopped) return discard()
      // Every entry the run wrote was refused: say so instead of reading as "nothing to do".
      const note = validation.dropped?.length ? describeDroppedEntries(validation.dropped) : undefined
      const budget = await validateSystemBudget(context, ledger, worktree, {
        revision: ledger.baseSha,
        validatedTipSha: validation.tipSha,
        finishedAt: child.finishedAt,
      })
      const detail = [note, budget.detail].filter(Boolean).join("; ") || undefined
      const decision = {
        outcome: "no_changes" as const,
        ...drop,
        ...(budget.reason === undefined ? {} : { reason: budget.reason }),
        ...(detail === undefined ? {} : { detail }),
      }
      await updateRunLedger(ledgerPath, {
        finalizePhase: "validated",
        validatedTipSha: validation.tipSha,
        validatedChangedPaths: [],
        ...drop,
        finalizeOutcome: decision.outcome,
        ...(decision.reason === undefined ? {} : { finalizeReason: decision.reason }),
        ...(decision.detail === undefined ? {} : { finalizeDetail: decision.detail }),
      })
      await cleanupAndRecord(context, ledger, runDir)
      return decision
    } else {
      const decision = {
        outcome: validation.status as Extract<ReflectionOutcome, "dirty_uncommitted" | "failed">,
        reason: "completion_validation",
        detail: validation.detail,
        ...drop,
      }
      await checkpointDecision(ledgerPath, decision)
      await cleanupAndRecord(context, ledger, runDir)
      return decision
    }
    ledger = await readFinalizationLedger(runDir, inputLedger)
  }

  if (validated === undefined) {
    if (ledger.mergePolicy === "auto") {
      const legacy = await probeLegacyAutoRunReceipt(worktree, ledger.runId)
      if (legacy.status === "integrated") {
        const budget = await validateSystemBudget(context, ledger, worktree, {
          revision: legacy.integrationSha,
          finishedAt: child.finishedAt,
        })
        const decision = { outcome: "merged" as const, integrationSha: legacy.integrationSha, ...budget }
        await checkpointIntegrated(ledgerPath, decision)
        await cleanupAndRecord(context, ledger, runDir)
        return decision
      }
    }
    if (disabled) return discard()
    const decision = { outcome: "failed" as const, reason: "missing_validated_tip" }
    await checkpointDecision(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }

  if (validated.tipSha === ledger.baseSha) {
    const decision = {
      outcome: "no_changes" as const,
      ...(await validateSystemBudget(context, ledger, worktree, {
        revision: ledger.baseSha,
        validatedTipSha: validated.tipSha,
        finishedAt: child.finishedAt,
      })),
    }
    await checkpointDecision(ledgerPath, decision)
    await cleanupAndRecord(context, ledger, runDir)
    return decision
  }
  const published = await finishIfPublished()
  if (published !== undefined) return published
  if (!existsSync(worktree.dir)) {
    const decision = { outcome: "failed" as const, reason: "missing_worktree" }
    await checkpointDecision(ledgerPath, decision)
    return decision
  }
  // Keep the existing diagnostic detail for a partial drop, including for older validated checkpoints.
  const dropped = await readDroppedTrailers(worktree.exec, worktree.dir, ledger.baseSha, validated.tipSha)
  const droppedNote = dropped.length > 0 ? describeDroppedEntries(dropped) : undefined
  const tip = validated
  // Asked again inside the lock: the setting can change, or the commit land, while the run waits for it.
  const integrated = await withReflectionWriterLock(context, async () => {
    const stopped = context.automaticDream?.disabled(ledger)
    if (stopped) return stopped
    return integrateValidatedReflection(worktree, {
      mode,
      runId: ledger.runId,
      summary: `${ledger.trigger} ${ledger.runId}`,
      validated: tip,
      withWriterLock: (operation) => operation(),
      stopped: () => context.automaticDream?.disabled(ledger) ?? false,
    })
  })
  if (integrated === "hold") return undefined
  if (integrated === true) return (await finishIfPublished()) ?? discard()
  maybeKillAt("after-merge")
  const budget =
    integrated.outcome === "merged" && integrated.integrationSha !== undefined
      ? await validateSystemBudget(context, ledger, worktree, {
          revision: integrated.integrationSha,
          validatedTipSha: validated.tipSha,
          finishedAt: child.finishedAt,
        })
      : {}
  const decision: DurableFinalizationDecision = {
    outcome: integrated.outcome,
    ...dropMetadata(dropped, worktree.dir),
    ...ledgerDrop(ledger),
    ...(integrated.detail === undefined && droppedNote === undefined
      ? {}
      : { detail: [integrated.detail, droppedNote].filter(Boolean).join("; ") }),
    ...(integrated.integrationSha === undefined ? {} : { integrationSha: integrated.integrationSha }),
    ...budget,
  }
  if (decision.outcome === "merged") await checkpointIntegrated(ledgerPath, decision)
  else await checkpointDecision(ledgerPath, decision)
  await cleanupAndRecord(context, ledger, runDir)
  return decision
}

function dropMetadata(
  entries: readonly { readonly path: string; readonly reason: string }[],
  worktreeDir: string,
): Pick<DurableFinalizationDecision, "droppedCount" | "dropReason"> {
  if (entries.length === 0) return {}
  const dropReason = dropReasonOf(entries)
  // That notice counts the notes left as they were: a new note that was left out is not in the worktree, and not one.
  const counted =
    dropReason === "lost_text" ? entries.filter((entry) => existsSync(join(worktreeDir, entry.path))) : entries
  return { droppedCount: counted.length, dropReason }
}

function ledgerDrop(ledger: ReservationRunLedger): Pick<DurableFinalizationDecision, "droppedCount" | "dropReason"> {
  return {
    ...(ledger.droppedCount === undefined ? {} : { droppedCount: ledger.droppedCount }),
    ...(ledger.dropReason === undefined ? {} : { dropReason: ledger.dropReason }),
  }
}

function validatedFromLedger(ledger: ReservationRunLedger): ValidatedReflectionTip | undefined {
  return ledger.validatedTipSha === undefined
    ? undefined
    : { tipSha: ledger.validatedTipSha, changedPaths: ledger.validatedChangedPaths ?? [] }
}

function decisionFromLedger(ledger: ReservationRunLedger): DurableFinalizationDecision | undefined {
  if (ledger.finalizeOutcome === undefined) return undefined
  return {
    outcome: ledger.finalizeOutcome,
    ...ledgerDrop(ledger),
    ...(ledger.finalizeReason === undefined ? {} : { reason: ledger.finalizeReason }),
    ...(ledger.finalizeDetail === undefined ? {} : { detail: ledger.finalizeDetail }),
    ...(ledger.integrationSha === undefined ? {} : { integrationSha: ledger.integrationSha }),
  }
}

async function checkpointDecision(path: string, decision: DurableFinalizationDecision): Promise<void> {
  await updateRunLedger(path, {
    finalizeOutcome: decision.outcome,
    ...(decision.droppedCount === undefined ? {} : { droppedCount: decision.droppedCount }),
    ...(decision.dropReason === undefined ? {} : { dropReason: decision.dropReason }),
    ...(decision.reason === undefined ? {} : { finalizeReason: decision.reason }),
    ...(decision.detail === undefined ? {} : { finalizeDetail: decision.detail }),
  })
}

async function checkpointIntegrated(path: string, decision: DurableFinalizationDecision): Promise<void> {
  await updateRunLedger(path, {
    finalizePhase: "integrated",
    finalizeOutcome: decision.outcome,
    ...(decision.droppedCount === undefined ? {} : { droppedCount: decision.droppedCount }),
    ...(decision.dropReason === undefined ? {} : { dropReason: decision.dropReason }),
    ...(decision.reason === undefined ? {} : { finalizeReason: decision.reason }),
    ...(decision.detail === undefined ? {} : { finalizeDetail: decision.detail }),
    integrationSha: decision.integrationSha,
  })
}

/**
 * Cleanup is bookkeeping that runs after the decision is durable. A leftover worktree or branch
 * used to throw here, which left an already-merged run unsettled until a later reconciliation and
 * re-reflected the same content. The run now settles on its real outcome, the ledger records the
 * leftover, and the reflection orphan sweep reclaims it. A worktree holding edits that could not be committed stays.
 */
export async function cleanupAndRecord(
  context: Pick<RunFinalizationContext, "identity">,
  ledger: ReservationRunLedger,
  runDir: string,
): Promise<void> {
  if (existsSync(join(runDir, KEPT_WORKTREE_FILENAME))) return
  const cleanup = await cleanupReflectionWorktree(worktreeFromLedger(context.identity, ledger))
  if (cleanup.worktreeRemoved && cleanup.branchRemoved) return
  await updateRunLedger(join(runDir, "ledger.json"), { cleanupIncomplete: true })
}
