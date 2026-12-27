import type { IsolationMergeResult, TaskIsolationSpec } from "../state"
import { readBaseline } from "./baseline-store"
import type { CoreMergeResult, IsolationHandle, IsolationRuntime, WorktreeBaseline } from "./runtime"

const RETAINING_KINDS = new Set(["not-applied", "branch-merge-failed"])

/** Every change the child made was applied or written as a patch, and nothing was left behind. */
function isCompleteCapture(result: IsolationMergeResult): boolean {
  if (result.patchPath === undefined || result.error !== undefined || result.partial === true) return false
  return !RETAINING_KINDS.has(result.kind)
}

export type SettleIsolationInput = {
  readonly runtime: IsolationRuntime
  readonly stateDir: string
  readonly taskId: string
  readonly isolation: TaskIsolationSpec
  /** Claim the right to change the parent after delta capture. Without a claim, only save artifacts. */
  readonly claimApply?: () => boolean
  readonly reason?: string
  readonly baseline?: WorktreeBaseline
  readonly handle?: IsolationHandle
}

export async function settleIsolation(input: SettleIsolationInput): Promise<IsolationMergeResult> {
  const started = Date.now()
  const baseline = input.baseline ?? readBaseline(input.stateDir, input.taskId)
  if (baseline === null) {
    return {
      kind: "retained",
      changesApplied: false,
      duration_ms: Date.now() - started,
      error: "isolation baseline is unavailable; the clone is left for manual inspection",
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    }
  }

  let core: CoreMergeResult
  let uncaptured: readonly string[]
  try {
    const delta = await input.runtime.captureDelta(input.isolation.merged_dir, baseline)
    uncaptured = delta.uncapturedRepos
    core = await input.runtime.merge({
      mode: input.isolation.mode,
      apply: input.isolation.apply && input.claimApply?.() === true,
      repoRoot: baseline.root.repoRoot,
      isolationDir: input.isolation.merged_dir,
      baseline,
      delta,
      id: input.taskId,
      artifactsDir: input.stateDir,
    })
  } catch (error) {
    return {
      kind: "retained",
      changesApplied: false,
      duration_ms: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    }
  }

  const merged = project(core, Date.now() - started, input.reason)
  const notice = `Work in these repositories is not in the patch, so the isolated copy is kept at ${input.isolation.merged_dir}: ${uncaptured.join(", ")}`
  const result =
    uncaptured.length === 0 ? merged : { ...merged, error: merged.error ? `${merged.error}\n${notice}` : notice }
  try {
    if (core.patches !== undefined && isCompleteCapture(result)) {
      await input.runtime.markSaved(input.isolation.base_dir, core.patches, result)
    }
    await disposeWorkspace(input, result, uncaptured.length > 0)
  } catch (error) {
    // The merge already finished. A busy workspace cannot undo changes in the parent.
    const message = error instanceof Error ? error.message : String(error)
    const warning = `Workspace disposal failed: ${message}`
    return { ...result, error: result.error ? `${result.error}\n${warning}` : warning }
  }
  return result
}

function project(core: CoreMergeResult, durationMs: number, reason: string | undefined): IsolationMergeResult {
  return {
    kind: core.kind,
    changesApplied: core.changes_applied,
    duration_ms: durationMs,
    summaryPath: core.summary_path,
    filesChanged: core.files_changed,
    ...(core.patch_path === undefined ? {} : { patchPath: core.patch_path }),
    ...(core.nested_patch_paths === undefined ? {} : { nestedPatchPaths: core.nested_patch_paths }),
    ...(core.branch_name === undefined ? {} : { branchName: core.branch_name }),
    ...(core.partial === undefined ? {} : { partial: core.partial }),
    ...(core.conflict === undefined ? {} : { conflict: core.conflict }),
    ...(core.manual_command === undefined ? {} : { manualCommand: core.manual_command }),
    ...(core.warning === undefined ? {} : { error: core.warning }),
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * A clone whose changes could not land is the user's only copy of that work, so it is renamed aside
 * instead of deleted. Without a handle (a crash salvaged by a later process) nothing is touched: the
 * startup sweep reclaims it once the owner is gone and the clone is marked saved.
 */
async function disposeWorkspace(
  input: SettleIsolationInput,
  result: IsolationMergeResult,
  uncaptured: boolean,
): Promise<void> {
  const handle = input.handle
  if (handle === undefined) return
  if (uncaptured || RETAINING_KINDS.has(result.kind)) {
    await input.runtime.retain(handle, uncaptured ? "uncaptured-repositories" : result.kind)
    return
  }
  await input.runtime.cleanup(handle)
}
