import { join } from "node:path"
import { existsSync, readFile, readdir } from "../fs/resilient"
import type { ReservedRun } from "./machine"
import { parseReservationRunLedger } from "./run-ledger"

const TERMINAL_SENTINELS = ["final.json", "abandoned.json", "quarantined.json"]

/** Legacy reservation and ledger clocks can differ even for the same launch. */
export const RESERVATION_GENERATION_SLACK_MS = 5_000

/** Identity of one reservation: a legacy run ID can be reserved again, so the ID alone is not enough. */
export function reservationGeneration(run: ReservedRun): string {
  return JSON.stringify({
    runId: run.runId,
    reservedAt: run.reservedAt,
    launcherPid: run.launcherPid,
    launcherHostname: run.launcherHostname,
    launcherMachineId: run.launcherMachineId,
    launcherProcessStart: run.launcherProcessStart,
  })
}

function unfinished(runsDir: string, name: string): boolean {
  return !name.startsWith(".") && !TERMINAL_SENTINELS.some((file) => existsSync(join(runsDir, name, file)))
}

export async function holdsOlderGeneration(reflectionDir: string, current: ReservedRun): Promise<boolean> {
  const runsDir = join(reflectionDir, "runs")
  if (!unfinished(runsDir, current.runId)) return false
  let ledger: ReturnType<typeof parseReservationRunLedger>
  try {
    ledger = parseReservationRunLedger(JSON.parse(await readFile(join(runsDir, current.runId, "ledger.json"), "utf8")))
  } catch {
    return false
  }
  if (ledger.reservationGeneration !== undefined) return ledger.reservationGeneration !== reservationGeneration(current)
  if (ledger.launcher && ledger.launcher.pid !== current.launcherPid) return true
  return Date.parse(ledger.startedAt) < Date.parse(current.reservedAt ?? "") - RESERVATION_GENERATION_SLACK_MS
}

/**
 * Another run still owns the reservation directory. `current` is the reservation being completed or released:
 * its own directory is skipped, unless that directory still holds a live ledger from an older generation of the same ID.
 */
export async function hasUnfinishedRun(reflectionDir: string, current?: ReservedRun): Promise<boolean> {
  const runsDir = join(reflectionDir, "runs")
  const names = await readdir(runsDir).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  })
  if (names.some((name) => name !== current?.runId && unfinished(runsDir, name))) return true
  return current !== undefined && holdsOlderGeneration(reflectionDir, current)
}
