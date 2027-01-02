import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { BACKOFF_MS, maxSendMs, postWithRetry, type AttemptGate, type OtlpFetch } from "./otlp-http"
import { createSpoolNotBefore } from "./otlp-spool-not-before"
import {
  claimBatch,
  deleteFile,
  dropFile,
  oldestSealedBatches,
  quarantineFile,
  releaseClaim,
  renewClaim,
  type SpoolContext,
} from "./otlp-spool-dir"
import { spoolRequest } from "./otlp-spool-file"
import type { TelemetryDiagnosticEvent } from "./types"

export type BatchSenderInput = {
  readonly ctx: SpoolContext
  readonly endpoint: string
  readonly ingestKey: string
  readonly fetch: OtlpFetch
  readonly requestTimeoutMs: number
  readonly leaseRenewIntervalMs: number
  readonly sleep: (ms: number, abort: AbortSignal) => Promise<void>
  readonly random: () => number
  readonly consent: () => boolean
  readonly onAccepted: () => void
  readonly report: (event: TelemetryDiagnosticEvent, error?: unknown) => void
}

/**
 * The timers' first wait after a failed batch is as long as its whole retry schedule, so a collector that is down
 * is being sent to at most half the time. The wait doubles up to a cap on how late a recovered one gets the backlog.
 */
const OUTAGE_PAUSE_MS = BACKOFF_MS.reduce((total, ms) => total + ms, 0)
const MAX_OUTAGE_PAUSE_MS = 10 * 60_000

/**
 * Sends sealed batches oldest first, one file per request, each under a renamed claim with a lease.
 * A file whose send must be retried later is skipped until the next flush, so an outage never spins.
 */
export class BatchSender {
  readonly #input: BatchSenderInput
  readonly #abort = new AbortController()
  readonly #deferred = new Set<string>()
  #pumping: Promise<void> | null = null
  #rerun = false
  #inFlight: string | undefined
  #claiming: Promise<unknown> | undefined
  #stopped = false
  #asked = false
  #passEnded = true
  #outage: { readonly sinceMs: number; readonly pauseMs: number } | undefined

  constructor(input: BatchSenderInput) {
    this.#input = input
  }

  /** A timer's cycle starts only after every batch had its turn, so one that always fails cannot hold up the rest. */
  newCycle(asked: boolean): void {
    if (asked || this.#passEnded) this.#deferred.clear()
  }

  /** `asked` marks a flush the caller wants: it sends during an outage, when the timers' sends are paused. */
  pump(asked = false): Promise<void> {
    this.#asked ||= asked
    if (this.#pumping !== null) {
      this.#rerun = true
      return this.#pumping
    }
    this.#pumping = (async () => {
      do {
        this.#rerun = false
        const passAsked = this.#asked
        this.#asked = false
        await this.#pass(passAsked)
      } while (this.#rerun && !this.#stopped)
    })().finally(() => {
      this.#pumping = null
    })
    return this.#pumping
  }

  /**
   * Releases the in-flight claim, and waits (no longer than `grace`) for a claim rename still in
   * progress so the pass can release that one too instead of leaving it claimed until its lease ends.
   */
  async stop(grace: Promise<void>): Promise<void> {
    this.#stopped = true
    this.#abort.abort()
    const inFlight = this.#inFlight
    if (inFlight !== undefined) this.#release(inFlight)
    const claiming = this.#claiming
    if (claiming !== undefined)
      await Promise.race([
        claiming.then(
          () => undefined,
          () => undefined,
        ),
        grace,
      ])
  }

  #release(claimed: string): void {
    try {
      releaseClaim(this.#input.ctx, claimed)
    } catch (error) {
      this.#input.report("telemetry_otlp_send_failed", error)
    }
  }

  #isPaused(): boolean {
    if (this.#outage === undefined) return false
    const elapsedMs = this.#input.ctx.nowMs() - this.#outage.sinceMs
    return elapsedMs >= 0 && elapsedMs < this.#outage.pauseMs
  }

  #noteOutage(): void {
    if (this.#isPaused()) return
    const pauseMs =
      this.#outage === undefined ? OUTAGE_PAUSE_MS : Math.min(this.#outage.pauseMs * 2, MAX_OUTAGE_PAUSE_MS)
    this.#outage = { sinceMs: this.#input.ctx.nowMs(), pauseMs }
  }

  async #pass(asked: boolean): Promise<void> {
    const ctx = this.#input.ctx
    // One directory listing serves a whole run of sends; the spool is re-listed only once that run
    // is used up, so a pass over n files costs O(n) directory reads instead of one per file.
    let pending: ReturnType<typeof oldestSealedBatches> = []
    this.#passEnded = false
    while (!this.#stopped && this.#input.consent()) {
      if (!asked && this.#isPaused()) return
      if (pending.length === 0) {
        try {
          pending = oldestSealedBatches(ctx.dir).filter((entry) => !this.#deferred.has(entry.batchId))
        } catch (error) {
          this.#input.report("telemetry_spool_sweep_failed", error)
          return
        }
      }
      const next = pending.shift()
      if (next === undefined) {
        this.#passEnded = true
        return
      }
      this.#deferred.add(next.batchId)
      // A claim that completes after stop() is released before the promise stop() waits on settles.
      const claiming = claimBatch(ctx, next).then((claimed) => {
        if (claimed === null || !this.#stopped) return claimed
        this.#release(claimed)
        return null
      })
      this.#claiming = claiming
      let claimed: string | null
      try {
        claimed = await claiming
      } catch (error) {
        // The batch keeps its name (or its lease runs out) and a later pass retries it; the pump never rejects.
        this.#input.report("telemetry_otlp_send_failed", error)
        claimed = null
      } finally {
        this.#claiming = undefined
      }
      if (claimed !== null) await this.#send(claimed)
    }
  }

  /**
   * Re-asserts the claim by renaming it to a fresh lease right before each attempt. Rename is the
   * mutual exclusion: if the lease expired while this process was stalled and another process took
   * the batch, the rename fails and this process never sends it. Withdrawn consent deletes it unsent.
   */
  #gate(): AttemptGate {
    if (!this.#input.consent()) return "withdrawn"
    const current = this.#inFlight
    const renewed = current === undefined ? null : renewClaim(this.#input.ctx, current)
    if (renewed === null) return "lost"
    this.#inFlight = renewed
    return "send"
  }

  async #send(claimed: string): Promise<void> {
    const ctx = this.#input.ctx
    this.#inFlight = claimed
    // Past the longest possible send, the lease is left to expire so another process can take over.
    const deadlineMs = ctx.nowMs() + maxSendMs(this.#input.requestTimeoutMs)
    const renew = setInterval(() => {
      if (ctx.nowMs() > deadlineMs) return
      const current = this.#inFlight
      // A timer has no caller to reject to: an error here would be an uncaught exception in the host.
      try {
        const renewed = current === undefined ? null : renewClaim(ctx, current)
        if (renewed !== null) this.#inFlight = renewed
      } catch (error) {
        this.#input.report("telemetry_spool_write_failed", error)
      }
    }, this.#input.leaseRenewIntervalMs)
    renew.unref?.()
    try {
      const request = spoolRequest(new Uint8Array(await readFile(join(ctx.dir, claimed))))
      if (request.kind === "corrupt") {
        quarantineFile(ctx, claimed)
        return
      }
      const outcome = await postWithRetry(
        {
          fetch: this.#input.fetch,
          sleep: this.#input.sleep,
          random: this.#input.random,
          endpoint: this.#input.endpoint,
          ingestKey: this.#input.ingestKey,
          abort: this.#abort.signal,
          requestTimeoutMs: this.#input.requestTimeoutMs,
          beforeAttempt: () => this.#gate(),
          notBefore: createSpoolNotBefore(ctx.dir),
        },
        request.signal,
        request.body,
      )
      const current = this.#inFlight ?? claimed
      if (outcome.kind === "accepted" || outcome.kind === "rejected") this.#outage = undefined
      if (outcome.kind === "accepted") {
        deleteFile(ctx.dir, current)
        this.#input.onAccepted()
        if (outcome.partial !== undefined && outcome.partial.rejected > 0) {
          this.#input.report("telemetry_otlp_partial_success", new Error(outcome.partial.message))
        }
      } else if (outcome.kind === "rejected") {
        dropFile(ctx, current, "rejected")
      } else if (outcome.kind === "withdrawn") {
        deleteFile(ctx.dir, current)
      } else if (outcome.kind === "lost") {
        return
      } else if (!this.#stopped) {
        releaseClaim(ctx, current)
        if (outcome.kind === "unavailable") this.#noteOutage()
        if (outcome.kind !== "aborted") this.#input.report("telemetry_otlp_send_failed")
      }
    } catch (error) {
      // After stop() the claim has already been released, so a read that lost the file is expected.
      if (this.#stopped) return
      this.#input.report("telemetry_otlp_send_failed", error)
      this.#release(this.#inFlight ?? claimed)
    } finally {
      clearInterval(renew)
      this.#inFlight = undefined
    }
  }
}
