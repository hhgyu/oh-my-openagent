import { join } from "node:path"
import { readFile } from "../fs/resilient"
import type { ReservedRun } from "./machine"
import { moveReservationFileAside } from "./reservation-files"
import { recordReflectionRunIdMark, reflectionRunNumber } from "./run-id-high-water"
import { parseReservationRunLedger } from "./run-ledger"

export const REFLECTION_LAUNCH_WINDOW_MS = 60_000
export const QUEUE_GRACE_MS = 24 * 60 * 60_000

export async function expiredLauncherLease(dir: string, active: ReservedRun, now: number): Promise<boolean> {
  const reserved = Date.parse(active.reservedAt ?? "")
  if (!Number.isFinite(reserved)) return false
  let end = reserved + REFLECTION_LAUNCH_WINDOW_MS
  if (now - end <= QUEUE_GRACE_MS) return false
  try {
    const raw = await readFile(join(dir, "runs", active.runId, "ledger.json"), "utf8")
    const ledger = parseReservationRunLedger(JSON.parse(raw))
    if (ledger.runId !== active.runId) return false
    // A queued supervisor still holds its lease, and its deadlines are placeholders until admission.
    if (ledger.queued === true) return false
    end = Math.max(end, ledger.hardDeadlineAt)
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return false
  }
  return now - end > QUEUE_GRACE_MS
}

/** The scheduler lock must cover both this move and the subsequent release. */
export async function archivePending(dir: string, runId: string, at: Date): Promise<void> {
  const number = reflectionRunNumber(runId)
  if (number > 0) await recordReflectionRunIdMark(dir, number)
  const bytes = await readFile(join(dir, "pending.json"), "utf8")
  if ((await moveReservationFileAside(dir, "pending.json", "stale", bytes, at)) === undefined) {
    throw new Error("Pending reflection changed during archival")
  }
}
