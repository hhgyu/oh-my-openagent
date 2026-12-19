import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import type { ReservedRun } from "./machine"
import { moveReservationFileAside } from "./reservation-files"
import { expiredLauncherLease, QUEUE_GRACE_MS } from "./stale-pending"
import {
  NOW,
  RUN,
  activeLock,
  cleanupReaperFixtures,
  reaperIdentity,
  runDir,
  validLedger,
  writeJson,
} from "./stale-lock-reaper.test-support"

afterEach(() => cleanupReaperFixtures())

const AGES_PAST_GRACE = NOW - 3 * QUEUE_GRACE_MS

describe("expiredLauncherLease", () => {
  test("#given a queued supervisor whose placeholder deadline and grace both passed #then its lease is not expired", async () => {
    const paths = reaperIdentity()
    const active = activeLock(paths, { reservedAt: new Date(AGES_PAST_GRACE).toISOString() }) as unknown as ReservedRun
    writeJson(
      join(runDir(paths, RUN), "ledger.json"),
      validLedger(RUN, {
        queued: true,
        hardDeadlineAt: AGES_PAST_GRACE + 60_000,
        deadlineAt: AGES_PAST_GRACE + 60_100,
      }),
    )

    expect(await expiredLauncherLease(paths.reflection, active, NOW)).toBe(false)
  })

  test("#given an admitted run whose deadline and grace passed #then its lease is expired", async () => {
    const paths = reaperIdentity()
    const active = activeLock(paths, { reservedAt: new Date(AGES_PAST_GRACE).toISOString() }) as unknown as ReservedRun
    writeJson(
      join(runDir(paths, RUN), "ledger.json"),
      validLedger(RUN, {
        queued: false,
        hardDeadlineAt: AGES_PAST_GRACE + 60_000,
        deadlineAt: AGES_PAST_GRACE + 60_100,
      }),
    )

    expect(await expiredLauncherLease(paths.reflection, active, NOW)).toBe(true)
  })
})

describe("moveReservationFileAside", () => {
  test("#given two queues archived in the same millisecond #then both archives keep their own bytes", async () => {
    const paths = reaperIdentity()
    const at = new Date(NOW)
    const file = join(paths.reflection, "pending.json")
    writeFileSync(file, "first")
    const first = await moveReservationFileAside(paths.reflection, "pending.json", "stale", "first", at)
    writeFileSync(file, "second")
    const second = await moveReservationFileAside(paths.reflection, "pending.json", "stale", "second", at)

    expect(first).toBeDefined()
    expect(second).toBeDefined()
    expect(second).not.toBe(first)
    expect(existsSync(file)).toBe(false)
    const archived = readdirSync(paths.reflection).filter((name) => name.startsWith("pending.json.stale-"))
    expect(archived.map((name) => readFileSync(join(paths.reflection, name), "utf8")).sort()).toEqual([
      "first",
      "second",
    ])
  })
})
