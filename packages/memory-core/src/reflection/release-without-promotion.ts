import { join } from "node:path"

import { readFile, stat, unlink } from "../fs/resilient"
import { TranscriptJournal } from "../journal/store"
import { createLockRecord } from "../locks/lock-record"
import { reflectionSchedulerLockPath } from "../locks/domains"
import { withLock } from "../locks/acquire"
import { ReflectionParkFile } from "./park-file"
import type { ReservedRun } from "./machine"
import { readRun, sameReservation } from "./reservation-files"
import { archivePending, expiredLauncherLease } from "./stale-pending"
import { hasUnfinishedRun } from "./unfinished-run"

export interface ReleaseWithoutPromotionOptions {
  readonly reflectionDir: string
  readonly transcriptsDir: string
  readonly locksDir: string
  readonly expected: ReservedRun
  readonly now?: () => Date
  /**
   * Runs under the scheduler lock once `expected` is confirmed as the active reservation, so no writer can
   * replace it meanwhile. Returning false leaves the reservation and queue untouched.
   */
  readonly beforeRelease?: (active: ReservedRun) => Promise<boolean>
}

export interface ReleaseWithoutPromotionResult {
  readonly released: boolean
  readonly pendingRunId?: string
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined
}

async function readPendingRunId(reflectionDir: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(reflectionDir, "pending.json"), "utf8"))
    const runId =
      typeof parsed === "object" && parsed !== null ? (parsed as { readonly runId?: unknown }).runId : undefined
    return typeof runId === "string" ? runId : undefined
  } catch (error) {
    if (errorCode(error) === "ENOENT" || error instanceof SyntaxError) return undefined
    throw error
  }
}

/**
 * Releases `runId`'s reservation as a failure WITHOUT promoting `pending.json` (DESIGN.r2 4.1b, H3).
 * `complete()` would promote the pending run under the caller's pid; from the CLI that pid exits at
 * once and the promoted run would itself be reaped as an interrupted launch. This applies the same
 * failure bookkeeping as a `failed` completion, archives expired work, and unlinks `active.lock`.
 * The next session promotes the pending run under its own pid (`ReflectionReservationStore.promotePending`).
 * Lock contention throws `LockContentionError` (the scheduler lock is taken with `waitTimeoutMs: 0`).
 */
export async function releaseReservationWithoutPromotion(
  options: ReleaseWithoutPromotionOptions,
): Promise<ReleaseWithoutPromotionResult> {
  const now = options.now ?? (() => new Date())
  const record = await createLockRecord("reflection-scheduler", { runId: options.expected.runId })
  return withLock(
    reflectionSchedulerLockPath(options.locksDir),
    record,
    async () => {
      const activePath = join(options.reflectionDir, "active.lock")
      const active = await readRun(activePath)
      if (!active || !sameReservation(active, options.expected)) return { released: false }
      if (options.beforeRelease !== undefined && !(await options.beforeRelease(active))) return { released: false }
      let pendingRunId = await readPendingRunId(options.reflectionDir)
      const at = now()
      if (
        pendingRunId !== undefined &&
        (await expiredLauncherLease(options.reflectionDir, active, at.getTime())) &&
        !(await hasUnfinishedRun(options.reflectionDir, active.runId))
      ) {
        await archivePending(options.reflectionDir, pendingRunId, at)
        pendingRunId = undefined
      }
      if (active.request.trigger !== "manual" && active.request.trigger !== "dream") {
        for (const conversationId of active.request.conversationIds) {
          const journalDir = join(options.transcriptsDir, conversationId)
          if (
            !(await stat(journalDir).then(
              (status) => status.isDirectory(),
              () => false,
            ))
          )
            continue
          await new TranscriptJournal({ journalDir, now }).recordReflectionFailure()
        }
      }
      await new ReflectionParkFile(options.reflectionDir, now).transition(active, active.runId, "failed", undefined)
      await unlink(activePath)
      return { released: true, ...(pendingRunId === undefined ? {} : { pendingRunId }) }
    },
    { waitTimeoutMs: 0 },
  )
}
