import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"
import { installRepoHooks } from "./spawn-supervisor-support"

import {
  GitMemoryRepo,
  buildDefaultSeedFiles,
  cleanupReflectionWorktree,
  maybeKillAt,
  type ReflectionFinalizeResult,
  type ReflectionWorktree,
  type ReservedRun,
} from "@oh-my-opencode/memory-core"

import type { SenpiOmoConfigResult } from "../../config-resolution"
import { resolveAgentReflectionSettings } from "../reflection-settings"
import { createRunWorktree } from "./create-run-worktree"
import { resolveAndPreflightMemoryLaunch } from "./memory-launch-preflight"
import { MemoryModelExhaustedError, type MemoryModelChain } from "./memory-model-attempts"
import type { MemoryLaunchRoute } from "./fork-cost"
import { prepareReflectionCandidateSpawn } from "./reflection-spawn-input"
import { withReflectionWriterLock } from "./reflection-writer-lock"
import type { ReflectionModelResolution } from "./resolve-model"
import { failReservationRun, finalizeRecordedOutcome, overrideFailedReservationRun } from "./run-finalization"
import type { RunFinalizationContext } from "./run-finalization-types"
import { readFinalizationLedger, reservationGeneration, type ReservationRunLedger } from "./reservation-run-ledger"
import { requireFinalizedResult } from "./runner-finalization-result"
import { cleanupSucceeded, errorMessage } from "./runner-results"
import type { ExecutionResult, ReflectionRunResult, SenpiSubprocessRunnerOptions } from "./runner-types"
import { runReflectionChild, SUPERVISOR_EXIT_PREFIX } from "./spawn"

export async function executeReflectionRun(input: {
  readonly run: ReservedRun
  readonly resolution: Extract<ReflectionModelResolution, { readonly kind: "resolved" }>
  readonly route?: MemoryLaunchRoute
  readonly loaded: SenpiOmoConfigResult
  readonly startedAt: string
  readonly options: SenpiSubprocessRunnerOptions
  readonly now: () => number
  readonly finalizationContext: () => RunFinalizationContext
  readonly appendLaunched: () => Promise<void>
  readonly onDispatch: () => void
}): Promise<ExecutionResult | ReflectionRunResult> {
  const { run, resolution, loaded, options } = input
  const repo = new GitMemoryRepo({ dir: options.identity.paths.repo, agentId: options.identity.id })
  try {
    const seeded = async (): Promise<boolean> => existsSync(join(repo.dir, ".git")) && (await repo.head()) !== null
    if (!(await seeded())) {
      await withReflectionWriterLock(options, async () => {
        if (await seeded()) return
        await repo.init({
          seedFiles: buildDefaultSeedFiles(),
          installHooks: installRepoHooks,
        })
      })
    }
  } catch (error) {
    return { outcome: "failed", reason: "repo_init_failed", detail: errorMessage(error) }
  }
  let worktree: ReflectionWorktree | undefined
  let launchedLedger: ReservationRunLedger | undefined
  const runDir = join(options.identity.paths.reflection, "runs", run.runId)
  try {
    maybeKillAt("after-reserve")
    worktree = await createRunWorktree(repo, run.runId, options.identity.paths)
    maybeKillAt("after-worktree")
    const activeWorktree = worktree
    const reflection = resolveAgentReflectionSettings(loaded.config.memory, options.identity.id)
    let hardDeadlineAt = input.now() + (options.deadlineMs ?? reflection.timeout_minutes * 60_000)
    const candidates: MemoryModelChain = [
      {
        model: resolution.model,
        ...(resolution.thinking === undefined ? {} : { thinking: resolution.thinking }),
      },
      ...resolution.fallbacks,
    ]
    const env = options.env ?? process.env
    let launched = false
    await (options.resolveAndPreflightLaunch ?? resolveAndPreflightMemoryLaunch)({
      candidates,
      senpiCommand: options.senpiCommand,
      senpiPrefixArgs: options.senpiPrefixArgs,
      env,
      envFlag: "SENPI_MEMORY_REFLECTION",
      configSources: loaded.sources,
      warn: (message, details) => options.logger?.warn(message, details),
      surfaceName: "reflection",
      attempt: async (candidate, attemptNumber, nextAttempt) => {
        // Queue time is excluded, but previous model attempts still consume the SAME run budget.
        if (attemptNumber > 1) {
          if (!launchedLedger) throw new Error("Missing previous reflection attempt")
          const previous = await readFinalizationLedger(runDir, launchedLedger)
          hardDeadlineAt = previous.hardDeadlineAt
        }
        const parentSessionFile = input.route?.route === "fork" ? options.resolveParentSessionFile?.() : undefined
        const parentCwd = input.route?.route === "fork" ? options.cwd : undefined
        const spawnArgs = await prepareReflectionCandidateSpawn({
          ...(parentSessionFile === undefined
            ? {}
            : { fork: { parentSessionFile, ...(parentCwd === undefined ? {} : { parentCwd }) } }),
          run,
          worktree: activeWorktree,
          mergePolicy: reflection.merge,
          category: reflection.category,
          candidate,
          attempt: attemptNumber,
          hardDeadlineAt,
          memoryRoot: options.memoryRoot,
          nextAttempt,
          config: loaded.config,
          identity: options.identity,
          env,
          senpiCommand: options.senpiCommand,
          senpiPrefixArgs: options.senpiPrefixArgs,
        })
        if (!launched) {
          await input.appendLaunched()
          launched = true
        }
        return runReflectionChild(spawnArgs, {
          onDispatch: input.onDispatch,
          reservationGeneration: reservationGeneration(run),
          onLedgerWritten: (ledger) => {
            launchedLedger = ledger
          },
          terminationGraceMs: options.terminationGraceMs,
          maxOutputBytes: options.maxOutputBytes,
          sandbox: options.sandbox,
          supervisorPath: options.supervisorPath,
          receiptsDir: options.identity.paths.runtime,
          receiptWarn: (message, fields) => options.logger?.warn(message, fields),
        })
      },
    })
  } catch (error) {
    return finalizeExecutionFailure(input, worktree, launchedLedger, error)
  }
  if (!launchedLedger) throw new Error("Missing reflection launch ledger")
  const context = input.finalizationContext()
  const finalized = await finalizeRecordedOutcome(context, runDir, launchedLedger)
  return requireFinalizedResult(finalized, context, launchedLedger)
}

async function finalizeExecutionFailure(
  input: Parameters<typeof executeReflectionRun>[0],
  worktree: ReflectionWorktree | undefined,
  ledger: ReservationRunLedger | undefined,
  error: unknown,
): Promise<ExecutionResult | ReflectionRunResult> {
  const runDir = join(input.options.identity.paths.reflection, "runs", input.run.runId)
  if (existsSync(join(runDir, "ledger.json"))) {
    if (!ledger) throw new Error(`Finalization ledger mismatch: ${input.run.runId}`)
    const context = input.finalizationContext()
    const finalized =
      error instanceof MemoryModelExhaustedError
        ? await overrideFailedReservationRun(context, runDir, ledger, error.message)
        : await failReservationRun(context, runDir, ledger, "failed", errorMessage(error), {
            recoverWorktreeTip: isSupervisorDeathWithoutOutcome(error),
          })
    return requireFinalizedResult(finalized, context, ledger)
  }
  const discarded = worktree === undefined ? undefined : await discardWorktree(worktree)
  return {
    outcome: "failed",
    reason: discarded !== undefined && !cleanupSucceeded(discarded) ? "cleanup_failed" : "spawn_failed",
    detail: [errorMessage(error), discarded?.detail].filter(Boolean).join("; "),
  }
}

/** Only a supervisor that died before publishing can have left a child's valid tip unrecorded. */
function isSupervisorDeathWithoutOutcome(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(SUPERVISOR_EXIT_PREFIX)
}

async function discardWorktree(worktree: ReflectionWorktree): Promise<ReflectionFinalizeResult> {
  const cleanup = await cleanupReflectionWorktree(worktree)
  return { status: "failed", cleanup }
}
