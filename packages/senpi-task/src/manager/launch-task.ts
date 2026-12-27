import type { ChildCreationPort, GuardedChild, ResumedChildTurn, RunPauseOwner } from "../pause/ports"
import type { EffectiveModelRecord, ResolvedModelRecord, TaskRecord, TaskTransitionAudit } from "../state"
import { transitionTaskRecord } from "../state"
import type { TaskRecordStore } from "../store"
import type { ManagedChildHandle } from "./child-handle"
import type { describeStartFailure } from "./start-failure"
import { isAdmissionHeld, isHostStartAdmissionRefused, type HeldStart } from "./start-admission"
import type { ManagedRunner, ManagedStartSpec, StartResult } from "./types"
import { logSpawnFailure, recordSpawnFailure, settledSpawnMessage, spawnFailureMessage } from "./spawn-failure"
import { isSameRun, launchRunOf } from "./launch-fence"
import { isTerminalRecord } from "./manager-helpers"

export type LaunchContext = {
  readonly record: TaskRecord
  readonly managedSpec: ManagedStartSpec
  readonly runner: ManagedRunner
  readonly model: string
}

export type LaunchOutcome =
  | {
      readonly ok: true
      readonly held?: HeldStart
      readonly run_epoch?: number
      readonly resolved_model?: ResolvedModelRecord
      readonly effective_model?: EffectiveModelRecord
      readonly queue_position?: number
    }
  | {
      readonly ok: false
      readonly error: string
      readonly failure_kind?: Extract<StartResult, { kind: "start_failed" }>["failure_kind"]
      readonly failure_reason?: Extract<StartResult, { kind: "start_failed" }>["failure_reason"]
    }

export type LaunchAdvance =
  | { readonly kind: "retry"; readonly context: LaunchContext }
  | {
      readonly kind: "queued"
      readonly runEpoch: number
      readonly resolvedModel: ResolvedModelRecord | undefined
      readonly queuePosition: number
    }
  | { readonly kind: "stale" }

export type LaunchPorts = {
  readonly store: TaskRecordStore
  readonly now: () => number
  readonly creation?: ChildCreationPort
  isShuttingDown(): boolean
  release(context: LaunchContext): void
  settleWaiters(taskId: string, terminal?: TaskRecord): void
  refusalUnsettled?(context: LaunchContext, error: unknown, reason: string): void
  discardIsolation?(taskId: string): Promise<void>
  occupyIsolation?(taskId: string): Promise<void>
  dropPending(taskId: string, reason?: "target_gone"): void
  advance(context: LaunchContext, error: unknown): LaunchAdvance | undefined
  failure(record: TaskRecord, error: unknown): ReturnType<typeof describeStartFailure>
  load(taskId: string): TaskRecord | null | undefined
  owns(context: LaunchContext, record: TaskRecord | null | undefined): boolean
  discard(context: LaunchContext, handle: ManagedChildHandle): Promise<void>
  forget(taskId: string): void
  install(context: LaunchContext, handle: ManagedChildHandle): void
  track(context: LaunchContext, handle: ManagedChildHandle, turn?: ResumedChildTurn): void
  park(context: LaunchContext): void
  paused(context: LaunchContext, owner: RunPauseOwner, childSeq: number): void
}

export async function launchTask(initial: LaunchContext, ports: LaunchPorts): Promise<LaunchOutcome> {
  try {
    initial.managedSpec.admission?.assertOpen()
    return await launchAdmitted(initial, ports)
  } catch (error) {
    if (isHostStartAdmissionRefused(error)) {
      try {
        return failRefusedHostAdmission(initial, ports, error)
      } finally {
        await discardUnstartedIsolation(initial, ports)
      }
    }
    if (!isAdmissionHeld(error)) throw error
    const held = initial.managedSpec.admission?.hold() ?? error.result
    ports.release(initial)
    return { ok: true, held }
  } finally {
    initial.managedSpec.admission?.leave()
  }
}

async function discardUnstartedIsolation({ record }: LaunchContext, ports: LaunchPorts): Promise<void> {
  if (!record.isolation || !ports.discardIsolation) return
  const current = ports.load(record.task_id)
  if (
    current &&
    isTerminalRecord(current) &&
    current.child_session_id === undefined &&
    current.host_session === undefined &&
    current.pid === undefined &&
    current.host_pid === record.host_pid &&
    current.parent_session_id === record.parent_session_id &&
    current.notification.run_epoch === record.notification.run_epoch &&
    current.residency_claim === record.residency_claim &&
    current.isolation?.merged_dir === record.isolation.merged_dir
  ) {
    await ports.discardIsolation(record.task_id)
  }
}

/** A known pre-runner refusal uses Native's existing transition/failure writers. Audit
 * append cannot run inside the record mutation or block the later terminal settlement. */
function failRefusedHostAdmission(initial: LaunchContext, ports: LaunchPorts, error: unknown): LaunchOutcome {
  let started = false
  let audit: TaskTransitionAudit | undefined
  try {
    ports.store.mutate(initial.record.task_id, (fresh) => {
      if (
        fresh.status !== "pending" ||
        fresh.host_pid !== initial.record.host_pid ||
        fresh.notification.run_epoch !== initial.record.notification.run_epoch ||
        fresh.parent_session_id !== initial.record.parent_session_id ||
        fresh.residency_claim !== initial.record.residency_claim
      )
        return fresh
      const result = transitionTaskRecord(fresh, { type: "start", timestamp: new Date(ports.now()).toISOString() })
      started = result.applied
      audit = result.audit
      return result.record
    })
  } catch (failure) {
    ports.release(initial)
    try {
      ports.settleWaiters(initial.record.task_id)
    } finally {
      ports.refusalUnsettled?.(initial, failure, "host-start-refusal-settlement-unavailable")
    }
    throw failure
  }
  if (!started) {
    ports.release(initial)
    ports.settleWaiters(initial.record.task_id)
    return { ok: false, error: "host admission retired after task ownership changed" }
  }
  const errors: unknown[] = []
  try {
    if (audit) ports.store.appendEvent(initial.record.task_id, { type: audit.type, payload: audit })
  } catch (failure) {
    errors.push(failure)
  }
  let outcome: LaunchOutcome | undefined
  try {
    outcome = fail(ports, initial, error)
  } catch (failure) {
    errors.push(failure)
  }
  if (errors.length) {
    const failure = errors.length === 1 ? errors[0] : new AggregateError(errors, "Host refusal bookkeeping incomplete")
    ports.refusalUnsettled?.(initial, failure, "host-start-refusal-settlement-unavailable")
    throw failure
  }
  if (outcome === undefined) throw new Error("Host refusal bookkeeping produced no launch outcome")
  return outcome
}
async function launchAdmitted(initial: LaunchContext, ports: LaunchPorts): Promise<LaunchOutcome> {
  if (ports.isShuttingDown()) {
    ports.release(initial)
    return { ok: false, error: "the session is shutting down" }
  }
  const timestamp = new Date(ports.now()).toISOString()
  let start: ReturnType<TaskRecordStore["transition"]>
  try {
    start = ports.store.transition(initial.record.task_id, {
      type: "start",
      expected_launch: launchRunOf(initial.record),
      timestamp,
    })
  } catch (cause) {
    // The runner has not been called. A sidecar commits the failure even while the Windows
    // target refuses both replacement and deletion.
    let failed: TaskRecord | null
    const error = spawnFailureMessage(cause)
    try {
      failed = recordSpawnFailure(ports.store, initial.record, error)
    } catch (failure) {
      const current = ports.load(initial.record.task_id)
      if (
        current?.status !== "error" ||
        !isSameRun(launchRunOf(initial.record), current) ||
        current.error_message !== error
      ) {
        ports.refusalUnsettled?.(initial, failure, "spawn-failure-settlement-unavailable")
        await discardUnstartedIsolation(initial, ports)
        return { ok: false, error: settledSpawnMessage(initial.record, current) }
      }
      logSpawnFailure(current.task_id, spawnFailureMessage(failure))
      failed = current
    } finally {
      ports.release(initial)
    }
    if (failed === null) {
      ports.refusalUnsettled?.(initial, cause, "spawn-failure-settlement-unavailable")
    } else if (isTerminalRecord(failed)) {
      // Claim the unused checkout before dropping steering advances the terminal run epoch.
      const cleanup = discardUnstartedIsolation(initial, ports)
      try {
        if (
          failed.status === "error" &&
          isSameRun(launchRunOf(initial.record), failed) &&
          failed.error_message === error
        ) {
          if (failed.pending_steering?.length) {
            try {
              ports.dropPending(failed.task_id, "target_gone")
            } catch (secondary) {
              logSpawnFailure(failed.task_id, spawnFailureMessage(secondary))
            }
          }
          ports.store.appendEvent(failed.task_id, { type: "task_start_failed", payload: { error_message: error } })
        }
      } catch (secondary) {
        logSpawnFailure(failed.task_id, spawnFailureMessage(secondary))
      } finally {
        ports.settleWaiters(initial.record.task_id, ports.load(failed.task_id) ?? failed)
        await cleanup
      }
    }
    return { ok: false, error }
  }
  if (!start.applied) {
    ports.release(initial)
    if (start.record.status === "cancelled" && isSameRun(launchRunOf(initial.record), start.record))
      ports.dropPending(initial.record.task_id)
    ports.settleWaiters(initial.record.task_id)
    return { ok: false, error: settledSpawnMessage(initial.record, start.record) }
  }
  let context = initial
  let handle: ManagedChildHandle
  let guarded: GuardedChild | undefined
  for (;;) {
    const { record, managedSpec, runner } = context
    try {
      await ports.occupyIsolation?.(record.task_id)
      managedSpec.admission?.assertOpen()
      managedSpec.admission?.creating()
      guarded =
        ports.creation === undefined || managedSpec.admission === undefined
          ? undefined
          : await ports.creation.startPaused(managedSpec, runner, managedSpec.admission)
      handle = guarded?.child ?? (await runner.start(managedSpec))
      break
    } catch (error) {
      if (isAdmissionHeld(error)) throw error
      const advanced = ports.advance(context, error)
      if (advanced?.kind === "queued")
        return {
          ok: true,
          run_epoch: advanced.runEpoch,
          resolved_model: advanced.resolvedModel,
          queue_position: advanced.queuePosition,
        }
      if (advanced?.kind === "stale") {
        ports.release(context)
        ports.settleWaiters(record.task_id)
        return { ok: false, error: "task stopped during launch" }
      }
      if (advanced?.kind === "retry") {
        context = advanced.context
        continue
      }
      return fail(ports, context, error)
    }
  }
  const { record, managedSpec } = context
  const current = ports.load(record.task_id)
  if (!ports.owns(context, current)) {
    await ports.discard(context, handle)
    return {
      ok: false,
      error: current?.status === "cancelled" ? "task was cancelled during launch" : "task stopped during launch",
    }
  }
  ports.install(context, handle)
  let turn: ResumedChildTurn | undefined
  if (guarded !== undefined) {
    try {
      const activation = await guarded.activate()
      if ("kind" in activation) {
        ports.store.transition(record.task_id, { type: "pause", timestamp: new Date(ports.now()).toISOString() })
        ports.park(context)
        ports.paused(context, activation.owner, activation.childSeq)
        if (managedSpec.admission === undefined) throw new Error("guarded child has no admission owner")
        return { ok: true, held: managedSpec.admission.hold() }
      }
      turn = activation
    } catch (error) {
      if (isAdmissionHeld(error)) {
        await ports.discard(context, handle)
        ports.forget(record.task_id)
        ports.release(context)
        return { ok: true, held: error.result }
      }
      const failure = fail(ports, context, error)
      await ports.discard(context, handle)
      ports.forget(record.task_id)
      return failure
    }
  }
  ports.track(context, handle, turn)
  const recorded = ports.load(record.task_id)
  return {
    ok: true,
    run_epoch: record.notification.run_epoch,
    ...(record.resolved_model === undefined ? {} : { resolved_model: record.resolved_model }),
    ...(recorded?.effective_model === undefined ? {} : { effective_model: recorded.effective_model }),
  }
}

function fail(ports: LaunchPorts, context: LaunchContext, error: unknown): LaunchOutcome {
  ports.release(context)
  try {
    const failure = ports.failure(context.record, error)
    return {
      ok: false,
      error: failure.errorMessage,
      ...(failure.failureKind === undefined ? {} : { failure_kind: failure.failureKind }),
      ...(failure.failureReason === undefined ? {} : { failure_reason: failure.failureReason }),
    }
  } finally {
    ports.settleWaiters(context.record.task_id)
  }
}
