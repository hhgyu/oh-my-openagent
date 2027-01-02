import { randomUUID } from "node:crypto"
import { join } from "node:path"

import { mkdir, stat } from "../fs/resilient"
import type { MemoryIdentity } from "../identity"
import type { TranscriptJournal } from "../journal"
import { createLockRecord, reflectionSchedulerLockPath, withLock } from "../locks"
import {
  completeTransition,
  evaluateTransitions,
  promoteTransition,
  reserveTransition,
  type CapturedConversation,
  type JournalSnapshot,
  type ReflectionEvent,
  type ReflectionOutcome,
  type ReflectionRequest,
  type ReservationState,
  type ReservedRun,
  type TriggerConfig,
} from "./machine"
import {
  gateReflectionRequest,
  isAutomaticReflectionRequest,
  markReflectionProbe,
  type ReflectionFailureSignal,
  type ReflectionParkState,
} from "./park"
import { loadDreamBudget } from "./dream-budget-loader"
import { PARK_FILENAME, ReflectionParkFile, type ReflectionParkTransition } from "./park-file"
import {
  currentLauncherIdentity,
  readRun,
  sameReservation,
  sweepReservationTemporaries,
  writeJsonAtomic,
  writeOptionalRun,
  type ReflectionLauncherIdentity,
} from "./reservation-files"

import { archivePending, expiredLauncherLease, QUEUE_GRACE_MS } from "./stale-pending"
import { hasUnfinishedRun, holdsOlderGeneration } from "./unfinished-run"

export {
  deliverDreamBudgetMiss,
  hasDreamBudgetHistory,
  loadDreamBudget,
  recordDreamBudgetMiss,
} from "./dream-budget-loader"
export { isDreamBudgetMiss, type DreamBudgetMiss } from "./dream-budget-record"
export type { ReflectionLauncherIdentity } from "./reservation-files"

export interface ReflectionReservationStoreOptions {
  readonly identity: MemoryIdentity
  readonly config: TriggerConfig
  readonly getJournal: (conversationId: string) => Promise<TranscriptJournal>
  readonly createRunId?: () => string | Promise<string>
  readonly now?: () => Date
  readonly launcherIdentity?: () => Promise<ReflectionLauncherIdentity>
}

type OrdinaryReservation =
  | { readonly status: "active" | "pending"; readonly run: ReservedRun }
  | { readonly status: "parked"; readonly park: ReflectionParkState; readonly nextProbeAt: string }

export type ReservationResult =
  OrdinaryReservation | { readonly status: "unchanged_system" } | { readonly status: "busy" }

export interface ReflectionReservationLockOptions {
  readonly waitTimeoutMs?: number
}

export interface ReflectionCompletionOptions extends ReflectionReservationLockOptions {
  readonly expectedActive?: ReservedRun
  readonly beforeRelease?: () => Promise<void>
  readonly deadLauncher?: { readonly active: ReservedRun; readonly checkedAt: number }
  readonly failure?: ReflectionFailureSignal
  readonly allEntriesDropped?: boolean
  /** The run's work is thrown away: its transcripts stay unread and the failure streak stays as it is. */
  readonly discarded?: true
  /** A dream left notes as they were because it would have lost text: the commit the notes stand at afterwards. */
  readonly notesPutBackAt?: string
}

export interface CompletionResult {
  readonly outcome: ReflectionOutcome
  readonly launch?: ReservedRun
  readonly park: ReflectionParkTransition
}

const RESERVATION_FILES = ["active.lock", "pending.json", PARK_FILENAME] as const

export class ReflectionReservationStore {
  private readonly activePath: string
  private readonly pendingPath: string
  private readonly parkFile: ReflectionParkFile
  private readonly schedulerLockPath: string
  private readonly createRunId: () => string | Promise<string>
  private readonly now: () => Date
  private readonly launcherIdentity: () => Promise<ReflectionLauncherIdentity>

  constructor(private readonly options: ReflectionReservationStoreOptions) {
    this.activePath = join(options.identity.paths.reflection, "active.lock")
    this.pendingPath = join(options.identity.paths.reflection, "pending.json")
    this.schedulerLockPath = reflectionSchedulerLockPath(options.identity.paths.locks)
    this.createRunId = options.createRunId ?? randomUUID
    this.now = options.now ?? (() => new Date())
    this.parkFile = new ReflectionParkFile(options.identity.paths.reflection, this.now)
    this.launcherIdentity = options.launcherIdentity ?? currentLauncherIdentity
  }

  async evaluate(conversationId: string, event: ReflectionEvent): Promise<OrdinaryReservation | null> {
    const journal = await this.options.getJournal(conversationId)
    if (event.kind === "compaction_accepted") {
      await journal.setPendingCompaction(true)
      return null
    }

    const evaluated = evaluateTransitions(
      {
        now: this.now().toISOString(),
        journal: { conversationId, state: await journal.getState(), snapshot: null },
        reservation: await this.readState(),
        config: this.options.config,
      },
      event,
    )
    if (evaluated.action.kind === "none") return null

    // A parked identity is refused before any snapshot is captured; tryReserve re-checks under the lock.
    const park = await this.parkFile.read()
    const gate = gateReflectionRequest(park, evaluated.action.request, this.now().toISOString())
    if (gate.kind === "parked") return { status: "parked", park, nextProbeAt: gate.nextProbeAt }

    const snapshots: CapturedConversation[] = []
    for (const id of evaluated.action.request.conversationIds) {
      const captured = await (await this.options.getJournal(id)).captureReflectionSnapshot()
      if (captured) snapshots.push({ conversationId: id, snapshot: captured })
    }
    const result = await this.tryReserve({ ...evaluated.action.request, snapshots })
    return result.status === "unchanged_system" || result.status === "busy" ? null : result
  }

  async tryReserve<Origin extends ReflectionRequest["origin"] = undefined>(
    request: ReflectionRequest & { origin?: Origin },
    signal?: AbortSignal,
  ): Promise<"pressure" extends Origin ? ReservationResult : OrdinaryReservation>
  async tryReserve(request: ReflectionRequest, signal?: AbortSignal): Promise<ReservationResult> {
    const pressure = request.trigger === "dream" && request.origin === "pressure"
    const budget = pressure ? await loadDreamBudget() : undefined
    // Minting happens INSIDE the scheduler lock: a disk-scoped factory derives the next id from
    // persisted state, so two processes reserving concurrently must not observe the same state.
    return this.locked(
      undefined,
      async () => {
        signal?.throwIfAborted()
        let current = await this.readStateUnlocked()
        signal?.throwIfAborted()
        // Pressure retries on the next settle. It must never join or displace queued work.
        if (pressure && (current.active || current.pending)) return { status: "busy" }
        const now = this.now().toISOString()
        const park = await this.parkFile.read()
        const gate = gateReflectionRequest(park, request, now)
        if (gate.kind === "parked") return { status: "parked", park, nextProbeAt: gate.nextProbeAt }
        if (budget && (await budget.pressureMissed(this.options.identity.paths))) return { status: "unchanged_system" }
        const runId = await this.createRunId()
        signal?.throwIfAborted()
        const deferred = await this.deferredPending(current)
        if (deferred) {
          await archivePending(this.options.identity.paths.reflection, deferred.runId, new Date(now))
          current = { active: current.active }
        }
        const transition = reserveTransition(current, request, runId)
        const state =
          transition.result === "active"
            ? { ...transition.state, active: await this.withLaunchOwner(transition.state.active) }
            : transition.state
        signal?.throwIfAborted()
        if (gate.kind === "probe" && transition.result === "active")
          await this.parkFile.write(markReflectionProbe(park, now))
        // Preserve a lone queue's original age and bytes while a fresh reservation runs.
        if (transition.result === "active" && current.pending !== undefined) {
          await writeOptionalRun(this.activePath, state.active)
        } else {
          await this.writeStateUnlocked(state)
        }
        const run = transition.result === "active" ? state.active : state.pending
        if (!run) throw new Error("Reservation transition did not produce a run")
        return { status: transition.result, run }
      },
      signal,
    )
  }

  /**
   * No worker took ownership. By default the journal and pending request stay for a healthy launcher;
   * "requeue" queues this run again, and "promote" drops it and returns the queued run to launch instead.
   */
  async releaseFailedLaunch(run: ReservedRun, action?: "requeue" | "promote"): Promise<ReservedRun | void> {
    // The launcher is wedged until this cleanup lands, so wait out scheduler contention instead of
    // timing out; a dead holder is still reclaimed by the lock layer.
    return this.locked(
      run.runId,
      async () => {
        const active = (await readRun(this.activePath)) ?? undefined
        // A late rejection may refer to a prior generation of the same legacy run ID.
        if (!sameReservation(active, run)) return
        const pending = action === undefined ? undefined : ((await readRun(this.pendingPath)) ?? undefined)
        if (action === "promote" && pending) {
          if (!(await hasUnfinishedRun(this.options.identity.paths.reflection, active)))
            return this.promoteUnlocked(pending)
        }
        if (action === "requeue") {
          const queued = reserveTransition({ active, pending }, run.request, run.runId)
          await writeOptionalRun(this.pendingPath, queued.state.pending)
        }
        await writeOptionalRun(this.activePath, undefined)
      },
      undefined,
      { waitTimeoutMs: Number.POSITIVE_INFINITY },
    )
  }

  async complete(
    runId: string,
    outcome: ReflectionOutcome,
    options?: ReflectionCompletionOptions,
  ): Promise<CompletionResult> {
    return this.locked(
      runId,
      async () => {
        let current = await this.readStateUnlocked()
        const recovery = options?.deadLauncher
        for (const expected of [options?.expectedActive, recovery?.active]) {
          if (expected && (expected.runId !== runId || !sameReservation(current.active, expected))) {
            throw new Error(`Reflection reservation changed before recovery: ${runId}`)
          }
        }
        if (current.active?.runId !== runId) throw new Error(`Reflection run is not active: ${runId}`)
        await options?.beforeRelease?.()
        const at = recovery?.checkedAt
        const dir = this.options.identity.paths.reflection
        const deferred = await this.deferredPending(current)
        const expired =
          at !== undefined && current.pending !== undefined && (await expiredLauncherLease(dir, current.active, at))
        const preservePending =
          current.pending !== undefined &&
          (deferred !== undefined || recovery !== undefined || options?.expectedActive !== undefined
            ? await hasUnfinishedRun(dir, current.active)
            : await holdsOlderGeneration(dir, current.active))
        if (current.pending && (preservePending || deferred || expired)) {
          if (!preservePending)
            await archivePending(dir, current.pending.runId, at === undefined ? this.now() : new Date(at))
          current = { active: current.active }
        }
        const conversationIds = new Set([
          ...(current.active?.request.conversationIds ?? []),
          ...(current.pending?.request.conversationIds ?? []),
        ])
        const journals = new Map<string, TranscriptJournal>()
        const snapshots = new Map<string, JournalSnapshot>()
        for (const conversationId of conversationIds) {
          const journal = await this.options.getJournal(conversationId)
          journals.set(conversationId, journal)
          snapshots.set(conversationId, {
            conversationId,
            state: await journal.getState(),
            snapshot: null,
          })
        }

        const settled = options?.discarded === true ? "failed" : outcome
        const transition = completeTransition(current, runId, settled, snapshots, this.options.config)
        const succeeded = settled === "merged" || settled === "no_changes"
        if (!succeeded && current.active?.request.trigger !== "manual" && current.active?.request.trigger !== "dream") {
          for (const id of current.active?.request.conversationIds ?? [])
            await journals.get(id)?.recordReflectionFailure()
        }
        for (const captured of transition.finalize) {
          const journal = journals.get(captured.conversationId)
          if (journal) await journal.finalizeReflection(captured.snapshot, true)
        }
        for (const conversationId of transition.clearPendingCompaction) {
          const journal = journals.get(conversationId)
          if (journal) await journal.setPendingCompaction(false)
        }
        if (succeeded && current.active?.request.trigger === "dream") {
          await writeJsonAtomic(join(this.options.identity.paths.runtime, "dream", "state.json"), {
            last_dream_at: this.now().toISOString(),
            lastRunId: runId,
            ...(options?.notesPutBackAt === undefined ? {} : { put_back_at: options.notesPutBackAt }),
          })
        }
        const park = await this.parkFile.transition(
          options?.discarded === true ? undefined : current.active,
          runId,
          settled,
          options,
        )
        // A dream whose notes were all put back is not a reason to skip queued work: the next dream is held instead.
        const suppressAutomatic =
          park.parked ||
          (outcome === "no_changes" && options?.allEntriesDropped === true && options.notesPutBackAt === undefined)
        const launch =
          suppressAutomatic &&
          transition.launch !== undefined &&
          isAutomaticReflectionRequest(transition.launch.request)
            ? undefined
            : transition.launch
        const promoted = launch === undefined ? undefined : await this.withLaunchOwner(launch)
        const nextState =
          promoted === undefined
            ? { ...transition.state, active: undefined }
            : { ...transition.state, active: promoted }
        if (preservePending) await writeOptionalRun(this.activePath, undefined)
        else await this.writeStateUnlocked(nextState)
        return {
          outcome,
          ...(promoted === undefined ? {} : { launch: promoted }),
          park,
        }
      },
      undefined,
      options,
    )
  }

  /**
   * Promotes a lone `pending.json` (no `active.lock`) under THIS process as launcher. Only a release
   * without promotion leaves that state (DESIGN.r2 4.1b); session reconcile calls this first.
   */
  async promotePending(lockOptions?: ReflectionReservationLockOptions): Promise<ReservedRun | undefined> {
    return this.locked(
      undefined,
      async () => {
        const current = await this.readStateUnlocked()
        if (current.active !== undefined || current.pending === undefined) return undefined
        if (await hasUnfinishedRun(this.options.identity.paths.reflection)) return undefined
        return this.promoteUnlocked(current.pending)
      },
      undefined,
      lockOptions,
    )
  }

  private async promoteUnlocked(pending: ReservedRun): Promise<ReservedRun | undefined> {
    const snapshots = new Map<string, JournalSnapshot>()
    for (const conversationId of pending.request.conversationIds) {
      const journal = await this.options.getJournal(conversationId)
      snapshots.set(conversationId, { conversationId, state: await journal.getState(), snapshot: null })
    }
    const transition = promoteTransition({ pending }, snapshots, this.options.config)
    // The same park gate tryReserve applies (DESIGN.r3 c.17): a parked identity drops an automatic run.
    const now = this.now().toISOString()
    const park = await this.parkFile.read()
    const gate =
      transition.launch === undefined ? undefined : gateReflectionRequest(park, transition.launch.request, now)
    if (gate?.kind === "parked") {
      await this.writeStateUnlocked({})
      return undefined
    }
    if (gate?.kind === "probe") await this.parkFile.write(markReflectionProbe(park, now))
    const promoted = await this.withLaunchOwner(transition.launch)
    await this.writeStateUnlocked(promoted === undefined ? transition.state : { ...transition.state, active: promoted })
    return promoted
  }

  /**
   * Moves `pending.json` aside as `pending.json.stale-<time>` (bytes unchanged) when `isStale` decides the queued
   * run must never launch late (#15917): nothing promotes it afterwards, and its run id stays minted. `isStale`
   * sees the state and when `pending.json` was last written, under the scheduler lock. Returns the run set aside.
   */
  async setAsidePending(
    isStale: (state: ReservationState, pendingWrittenAt: number | undefined) => Promise<boolean>,
    lockOptions?: ReflectionReservationLockOptions,
  ): Promise<ReservedRun | undefined> {
    return this.locked(
      undefined,
      async () => {
        const state = await this.readStateUnlocked()
        if (state.pending === undefined) return undefined
        const writtenAt = await stat(this.pendingPath).then(
          (status) => status.mtimeMs,
          () => undefined,
        )
        if (!(await isStale(state, writtenAt))) return undefined
        const reflectionDir = this.options.identity.paths.reflection
        await archivePending(reflectionDir, state.pending.runId, this.now())
        return state.pending
      },
      undefined,
      lockOptions,
    )
  }

  async readState(lockOptions?: ReflectionReservationLockOptions): Promise<ReservationState> {
    return this.locked(undefined, () => this.readStateUnlocked(), undefined, lockOptions)
  }

  async readPark(lockOptions?: ReflectionReservationLockOptions): Promise<ReflectionParkState> {
    return this.locked(undefined, () => this.parkFile.read(), undefined, lockOptions)
  }

  private async deferredPending(state: ReservationState): Promise<ReservedRun | undefined> {
    if (!state.pending || !state.active?.reservedAt) return undefined
    const ageAtReservation = Date.parse(state.active.reservedAt) - (await stat(this.pendingPath)).mtimeMs
    return ageAtReservation > QUEUE_GRACE_MS ? state.pending : undefined
  }

  private async withLaunchOwner(run: ReservedRun | undefined): Promise<ReservedRun | undefined> {
    if (run === undefined) return undefined
    const launcher = await this.launcherIdentity()
    return {
      ...run,
      reservedAt: this.now().toISOString(),
      launcherPid: launcher.pid,
      ...(launcher.machineId === null ? {} : { launcherMachineId: launcher.machineId }),
      launcherHostname: launcher.hostname,
      launcherProcessStart: launcher.processStart,
    }
  }

  private async locked<T>(
    runId: string | undefined,
    task: () => Promise<T>,
    signal?: AbortSignal,
    lockOptions?: ReflectionReservationLockOptions,
  ): Promise<T> {
    signal?.throwIfAborted()
    const record = await createLockRecord("reflection-scheduler", runId ? { runId } : {})
    signal?.throwIfAborted()
    return withLock(this.schedulerLockPath, record, task, {
      waitTimeoutMs: lockOptions?.waitTimeoutMs ?? 5_000,
      signal,
    })
  }

  private async readStateUnlocked(): Promise<ReservationState> {
    // The scheduler lock excludes every reservation/dream-state writer, so even fresh
    // temporaries here belong to an interrupted operation, not another live write.
    await sweepReservationTemporaries(this.options.identity.paths.reflection, RESERVATION_FILES)
    await sweepReservationTemporaries(join(this.options.identity.paths.runtime, "dream"), ["state.json"])
    const active = await readRun(this.activePath)
    const pending = await readRun(this.pendingPath)
    return {
      ...(active === null ? {} : { active }),
      ...(pending === null || pending.runId === active?.runId ? {} : { pending }),
    }
  }

  private async writeStateUnlocked(state: ReservationState): Promise<void> {
    await mkdir(this.options.identity.paths.reflection, { recursive: true, mode: 0o700 })
    await writeOptionalRun(this.activePath, state.active)
    await writeOptionalRun(this.pendingPath, state.pending)
  }
}
