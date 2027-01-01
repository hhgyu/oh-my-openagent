import {
  probeLegacyAutoRunReceipt,
  recordDreamBudgetMiss,
  validateDreamTokenBudget,
  type ReflectionWorktree,
} from "@oh-my-opencode/memory-core"
import { estimateCommittedSystemTokens } from "@oh-my-opencode/memory-core/commands/tokens"
import type { ReservationRunLedger } from "./reservation-run-ledger"
import type { DurableFinalizationDecision, RunFinalizationContext } from "./run-finalization-types"

export interface DreamBudgetEvidence {
  readonly revision: string
  /** Absent when no validated tip survived; the miss is then reported but not remembered. */
  readonly validatedTipSha?: string
  readonly finishedAt: string
}

/**
 * The committed system/ estimate against a dream's target. A miss is remembered for that system/ tree, so the
 * next pressure dream waits until system/ changes instead of cutting further. A document-maintenance dream may
 * only touch its target doc, so it does not own the target.
 */
export async function validateSystemBudget(
  context: RunFinalizationContext,
  ledger: ReservationRunLedger,
  worktree: ReflectionWorktree,
  { revision, validatedTipSha, finishedAt }: DreamBudgetEvidence,
): Promise<Pick<DurableFinalizationDecision, "reason" | "detail">> {
  if (ledger.kind !== "dream" || ledger.origin === undefined || ledger.systemTokenTarget === undefined) return {}
  if (ledger.targetDoc !== undefined) return {}
  let estimate: Awaited<ReturnType<typeof estimateCommittedSystemTokens>>
  try {
    estimate = await estimateCommittedSystemTokens(worktree.parent, revision, context.now())
  } catch (error) {
    // The dream's work is already settled here: an unknown size must not keep it from being checkpointed.
    console.warn("Could not measure system/ after a dream", error)
    return {}
  }
  const validation = validateDreamTokenBudget({
    origin: ledger.origin,
    totalTokens: estimate.totalTokens,
    targetTokens: ledger.systemTokenTarget,
  })
  if (validation.status !== "budget_not_met") {
    return {
      detail: `Committed system/ estimate is ${validation.totalTokens} tokens; dream target is below ${validation.targetTokens} tokens`,
    }
  }
  if (validatedTipSha !== undefined) {
    try {
      // Integration may have raced another writer. Ancestry alone only proves reachability,
      // and its HEAD may include changes made after this dream.
      if (revision !== ledger.baseSha) {
        const receipt = await probeLegacyAutoRunReceipt(worktree, ledger.runId)
        if (receipt.status !== "integrated" || receipt.integrationSha !== revision) return {}
      }
      const matched = await recordDreamBudgetMiss(
        context.identity.paths,
        revision === ledger.baseSha ? "HEAD" : revision,
        validatedTipSha,
        {
          totalTokens: validation.totalTokens,
          targetTokens: validation.targetTokens,
          files: estimate.files.slice(0, 3).map(({ path, tokens }) => ({ path, tokens })),
          at: finishedAt,
        },
      )
      // system/ is no longer what the dream left behind: someone changed it, so this is not its miss.
      if (!matched) return {}
    } catch (error) {
      console.warn("Could not record dream budget miss", error)
    }
  }
  return { reason: "budget_not_met", detail: validation.detail }
}
