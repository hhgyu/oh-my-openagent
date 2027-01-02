import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import { hasUnfinishedRun, type ReservedRun } from "@oh-my-opencode/memory-core"

import { emitMemoryReceipt } from "../receipts-port"
import { readRunJson } from "./run-artifacts"
import { classifyRunProcess, isLauncherDead } from "./run-liveness"
import type { ReconcileContext } from "./run-reconciliation"
import { launcherIsLocal } from "./run-reconciliation-prelaunch"
import { parseReservationRunLedger } from "./reservation-run-ledger"

/** How long past its holder's lease a queued run may still launch; a reboot mid-run is recovered well inside it. */
const STALE_QUEUE_GRACE_MS = 24 * 60 * 60_000
const LAUNCH_WINDOW_MS = 60_000

/**
 * A queued automatic dream is set aside at once while dreams are off, and holds the queue while the setting
 * cannot be read. Otherwise:
 *
 * A run queued behind a reservation whose holder is gone must not be replayed days later (#15917). Before
 * anything promotes `pending.json`, it is set aside (moved, never deleted, with a receipt) when either:
 * - the active reservation's launcher is proven dead on this machine (by the shared machine-aware ownership rule,
 *   launcherHostOwnership, as prelaunch release uses) and its lease (the launch window after
 *   `reservedAt`, extended to the run ledger's hard deadline) ended more than `STALE_QUEUE_GRACE_MS` ago; or
 * - no reservation is active, no run dir holds an unfinished run (no lease record of any kind, on any host), and
 *   `pending.json` was last written more than `STALE_QUEUE_GRACE_MS` ago.
 * A live, unprovable or other-host launcher, or any unfinished run, keeps the queue. An operator replays a set-aside
 * run on purpose by copying it back (worker/AGENTS.md). The active reservation itself is settled by the
 * rest of the pass as before; the triggers then request whatever the current state needs.
 */
export async function setAsideStaleQueue(context: ReconcileContext): Promise<"defer" | "continue" | "hold"> {
  // Promotion without an archival port could launch a queued run that must never run late.
  if (context.reservation.setAsidePending === undefined) {
    const state = await context.reservation.readState(
      context.deferOnSchedulerContention ? { waitTimeoutMs: 0 } : undefined,
    )
    return state.pending === undefined ? "continue" : "defer"
  }
  let deferPromotion = false
  let disabled: boolean | "hold" | undefined
  const setAside = await context.reservation.setAsidePending(
    async ({ active, pending }, pendingWrittenAt) => {
      disabled = pending && context.automaticDream?.disabled(pending.request)
      if (disabled) return disabled === true
      const now = context.now()
      if (active === undefined) {
        if (pendingWrittenAt === undefined || now - pendingWrittenAt <= STALE_QUEUE_GRACE_MS) return false
        deferPromotion = true
        return !(await hasUnfinishedRun(context.identity.paths.reflection))
      }
      if (active.launcherPid === undefined || !(await launcherIsLocal(context, active))) return false
      const leaseEndedAt = await readLeaseEnd(context, active)
      if (leaseEndedAt === undefined || now - leaseEndedAt <= STALE_QUEUE_GRACE_MS) return false
      if (!(await isLauncherDead(active.launcherPid, active.launcherProcessStart, context))) return false
      // Another unfinished run may still be live work this queue waits behind: releasing the active
      // reservation now would promote it, so the whole promotion step waits for a later pass.
      if (await hasUnfinishedRun(context.identity.paths.reflection, active)) {
        deferPromotion = true
        return false
      }
      return true
    },
    context.deferOnSchedulerContention ? { waitTimeoutMs: 0 } : undefined,
  )
  if (setAside === undefined) {
    if (disabled === "hold") return "hold"
    return deferPromotion ? "defer" : "continue"
  }
  if (disabled) context.automaticDream?.logDisabled(setAside.runId)
  const { trigger, origin } = setAside.request
  await emitMemoryReceipt(
    context.identity.paths.runtime,
    {
      kind: trigger === "dream" ? "dream" : "reflection",
      runId: setAside.runId,
      trigger: origin ?? trigger,
      event: "abandoned",
      generation: new Date(context.now()).toISOString(),
      reason: disabled ? "stale_dream" : "queue_stale",
    },
    context.receipts,
    context.warn,
  )
  return "continue"
}

// A lease never ends before the launch window after `reservedAt`: a ledger left by an older generation of the same
// run id carries an earlier hard deadline that says nothing about this reservation.
async function readLeaseEnd(context: ReconcileContext, active: ReservedRun): Promise<number | undefined> {
  const reservedAt = active.reservedAt === undefined ? Number.NaN : Date.parse(active.reservedAt)
  if (!Number.isFinite(reservedAt)) return undefined
  const ledgerPath = join(context.identity.paths.reflection, "runs", active.runId, "ledger.json")
  if (!existsSync(ledgerPath)) return reservedAt + LAUNCH_WINDOW_MS
  try {
    const ledger = parseReservationRunLedger(await readRunJson<unknown>(ledgerPath))
    // A ledger for another run proves nothing about this reservation's lease.
    if (ledger.runId !== active.runId) return undefined
    // The execution deadline is a placeholder until the supervisor gets an admission slot.
    if (ledger.queued === true) {
      const supervisor = await classifyRunProcess(ledger.pid, ledger.processStart, context)
      if (supervisor === "alive" || supervisor === "unknown") return undefined
    }
    return Math.max(reservedAt + LAUNCH_WINDOW_MS, ledger.hardDeadlineAt)
  } catch {
    // An unreadable ledger proves no lease: the queue is kept and the pass quarantines the run as before.
    return undefined
  }
}
