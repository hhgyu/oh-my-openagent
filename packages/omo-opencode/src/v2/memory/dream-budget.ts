// The dream system-token budget, ported from omo-senpi:
// - pressure (`status.ts` `refreshMemoryStatus`): the prompt size of the committed `system/` notes at HEAD
//   (memory-core `estimateCommittedSystemTokens`), at or above floor(0.8 * compile_warn_tokens) requests a `pressure` dream;
// - the target handed to the dream child (`worker/reflection-spawn-input.ts`): the same soft ratio;
// - the finalization check (`worker/system-budget.ts` `validateSystemBudget`): the committed estimate of the
//   commit a dream left behind goes through `validateDreamTokenBudget`. A pressure dream that left it at or
//   above its target keeps its outcome, records `budget_not_met` (no park failure) and remembers the miss for
//   that `system/` tree, so no pressure dream runs again until `system/` changes; every dream records the estimate.
// - the notice (`dream-budget-delivery.ts`): a remembered miss is told to the person once.

import {
  deliverDreamBudgetMiss,
  GitMemoryRepo,
  hasDreamBudgetHistory,
  recordDreamBudgetMiss,
  stripDisplayControls,
  validateDreamTokenBudget,
  type DreamBudgetMiss,
  type ReflectionWorktree,
  type ReservedRun,
} from "@oh-my-opencode/memory-core"
import { estimateCommittedSystemTokens } from "@oh-my-opencode/memory-core/commands/tokens"
import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"
import type { BoundMemorySession } from "./binding"
import type { ReflectionDecision } from "./reflection-failure"

const MEMORY_PRESSURE_SOFT_RATIO = 0.8

/** The configured `compile_warn_tokens` advisory and its soft-pressure target. */
export function dreamTokenBudget(bound: Pick<BoundMemorySession, "settings">): {
  readonly budget: number
  readonly target: number
} {
  const budget = bound.settings.compile_warn_tokens
  return { budget, target: Math.floor(MEMORY_PRESSURE_SOFT_RATIO * budget) }
}

/** Senpi's committed `system/` estimate at HEAD; `null` when the memory repo has no commit yet. */
async function committedSystemTokens(repoDir: string, identity: string): Promise<number | null> {
  if (!existsSync(join(repoDir, ".git"))) return null
  const repo = new GitMemoryRepo({ dir: repoDir, agentId: identity })
  const head = await repo.head()
  if (head === null) return null
  return (await estimateCommittedSystemTokens(repo, head)).totalTokens
}

/** True when the committed `system/` tree reached soft pressure (the bind-time `pressure` origin). */
export async function underSystemTokenPressure(
  bound: Pick<BoundMemorySession, "settings" | "paths" | "identity">,
): Promise<boolean> {
  const estimate = await committedSystemTokens(bound.paths.repo, bound.identity)
  return estimate !== null && estimate >= dreamTokenBudget(bound).target
}

/**
 * Records the budget check of a finished dream on its decision; other runs pass through. A document
 * maintenance dream may only touch its target, so it does not own the system/ target.
 */
export async function applyDreamTokenBudget(
  bound: BoundMemorySession,
  run: ReservedRun,
  decision: ReflectionDecision,
  worktree: ReflectionWorktree,
): Promise<ReflectionDecision> {
  const { origin, targetDoc, trigger } = run.request
  if (trigger !== "dream" || origin === undefined || targetDoc !== undefined || decision.discarded) return decision
  if (decision.outcome !== "merged" && decision.outcome !== "no_changes") return decision
  const revision = decision.integrationSha ?? worktree.baseSha
  const estimate = await estimateCommittedSystemTokens(worktree.parent, revision)
  const validation = validateDreamTokenBudget({
    origin,
    totalTokens: estimate.totalTokens,
    targetTokens: dreamTokenBudget(bound).target,
  })
  if (validation.status !== "budget_not_met") {
    // A dream that merged nothing keeps what its child reported, such as the models it tried.
    if (decision.outcome !== "merged") return decision
    return {
      ...decision,
      detail: `Committed system/ estimate is ${validation.totalTokens} tokens; dream target is below ${validation.targetTokens} tokens`,
    }
  }
  if (decision.validatedTipSha !== undefined) {
    const matched = await recordDreamBudgetMiss(
      bound.paths,
      revision === worktree.baseSha ? "HEAD" : revision,
      decision.validatedTipSha,
      {
        totalTokens: validation.totalTokens,
        targetTokens: validation.targetTokens,
        files: estimate.files.slice(0, 3).map(({ path, tokens }) => ({ path, tokens })),
        at: new Date().toISOString(),
      },
    )
    // system/ is no longer what the dream left behind: someone changed it, so this is not its miss.
    if (!matched) return decision
  }
  return { ...decision, reason: "budget_not_met", detail: validation.detail }
}

function describeDreamBudgetMiss(miss: DreamBudgetMiss): string {
  return [
    `Dream missed the system memory target. The dream on ${miss.at.slice(0, 10)} estimated ${miss.totalTokens} tokens in system/. Its target was below ${miss.targetTokens}.`,
    ...miss.files.map(({ path, tokens }) => `- ${stripDisplayControls(path)}: ${tokens} tokens`),
  ].join("\n")
}

/** Memory identities whose notice is being posted by this process, so that two triggers do not post it twice. */
const posting = new Set<string>()

/**
 * Posts a remembered, not yet told miss for the current system/ tree. It counts as told only after `post` reports
 * success, so a notice that could not be posted is offered again.
 */
export async function deliverDreamBudgetNotice(
  bound: Pick<BoundMemorySession, "paths">,
  post: (text: string) => Promise<boolean>,
): Promise<void> {
  const key = bound.paths.reflection
  if (!(await hasDreamBudgetHistory(bound.paths)) || posting.has(key)) return
  posting.add(key)
  try {
    let pending: DreamBudgetMiss | undefined
    // `false` from the callback reads the miss and leaves it untold.
    await deliverDreamBudgetMiss(bound.paths, (miss) => {
      pending = miss
      return false
    })
    if (pending === undefined || !(await post(describeDreamBudgetMiss(pending)))) return
    const told = pending.systemTree
    await deliverDreamBudgetMiss(bound.paths, (miss) => miss.systemTree === told)
  } finally {
    posting.delete(key)
  }
}
