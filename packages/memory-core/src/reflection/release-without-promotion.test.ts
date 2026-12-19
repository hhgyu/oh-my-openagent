import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import type { ReservedRun } from "./machine"
import { releaseReservationWithoutPromotion } from "./release-without-promotion"
import {
  NOW,
  RUN,
  activeLock,
  cleanupReaperFixtures,
  pendingRun,
  reaperIdentity,
  runDir,
  validLedger,
  writeJson,
} from "./stale-lock-reaper.test-support"
import { reservationGeneration } from "./unfinished-run"

afterEach(() => cleanupReaperFixtures())

function release(
  paths: ReturnType<typeof reaperIdentity>,
  expected: ReservedRun,
  beforeRelease?: (active: ReservedRun) => Promise<boolean>,
) {
  return releaseReservationWithoutPromotion({
    reflectionDir: paths.reflection,
    transcriptsDir: paths.transcripts,
    locksDir: join(paths.runtime, "locks"),
    expected,
    now: () => new Date(NOW),
    ...(beforeRelease === undefined ? {} : { beforeRelease }),
  })
}

const EXPIRED = { reservedAt: new Date(NOW - 3 * 86_400_000).toISOString() }
const EXPIRED_DEADLINES = { hardDeadlineAt: NOW - 3 * 86_400_000, deadlineAt: NOW - 3 * 86_400_000 + 100 }

describe("releaseReservationWithoutPromotion", () => {
  test("#given an expired lease and another unfinished run #when released #then the queue is kept", async () => {
    const paths = reaperIdentity()
    const expected = activeLock(paths, EXPIRED) as unknown as ReservedRun
    pendingRun(paths)
    mkdirSync(runDir(paths, "reflection-run-70"), { recursive: true })

    const result = await release(paths, expected)

    expect(result).toEqual({ released: true, pendingRunId: "reflection-run-65" })
    expect(existsSync(join(paths.reflection, "pending.json"))).toBe(true)
  })

  test("#given an expired lease and no other unfinished run #when released #then the queue is archived", async () => {
    const paths = reaperIdentity()
    const expected = activeLock(paths, EXPIRED) as unknown as ReservedRun
    pendingRun(paths)

    const result = await release(paths, expected)

    expect(result).toEqual({ released: true })
    expect(existsSync(join(paths.reflection, "pending.json"))).toBe(false)
  })

  test("#given the current reservation's own live ledger #when released #then the queue is archived", async () => {
    const paths = reaperIdentity()
    const expected = activeLock(paths, EXPIRED) as unknown as ReservedRun
    pendingRun(paths)
    writeJson(
      join(runDir(paths, RUN), "ledger.json"),
      validLedger(RUN, { ...EXPIRED_DEADLINES, reservationGeneration: reservationGeneration(expected) }),
    )

    const result = await release(paths, expected)

    expect(result).toEqual({ released: true })
    expect(existsSync(join(paths.reflection, "pending.json"))).toBe(false)
  })

  test.each([
    ["another reservation generation", { reservationGeneration: "{}" }],
    ["no generation and a start before the reservation", { startedAt: new Date(NOW - 4 * 86_400_000).toISOString() }],
  ])("#given the same run id still live from %s #when released #then the queue is kept", async (_name, ledger) => {
    const paths = reaperIdentity()
    const expected = activeLock(paths, EXPIRED) as unknown as ReservedRun
    pendingRun(paths)
    writeJson(join(runDir(paths, RUN), "ledger.json"), validLedger(RUN, { ...EXPIRED_DEADLINES, ...ledger }))

    const result = await release(paths, expected)

    expect(result).toEqual({ released: true, pendingRunId: "reflection-run-65" })
    expect(existsSync(join(paths.reflection, "pending.json"))).toBe(true)
  })

  test("#given beforeRelease declines #when released #then the reservation and queue are untouched", async () => {
    const paths = reaperIdentity()
    const expected = activeLock(paths, EXPIRED) as unknown as ReservedRun
    pendingRun(paths)
    const lock = readFileSync(join(paths.reflection, "active.lock"), "utf8")

    const result = await release(paths, expected, async () => false)

    expect(result).toEqual({ released: false })
    expect(readFileSync(join(paths.reflection, "active.lock"), "utf8")).toBe(lock)
    expect(existsSync(join(paths.reflection, "pending.json"))).toBe(true)
  })

  test("#given a reservation that no longer matches #when released #then beforeRelease never runs", async () => {
    const paths = reaperIdentity()
    const expected = activeLock(paths) as unknown as ReservedRun
    let ran = false

    const result = await release(paths, { ...expected, launcherPid: 1 }, async () => {
      ran = true
      return true
    })

    expect(result).toEqual({ released: false })
    expect(ran).toBe(false)
  })
})
