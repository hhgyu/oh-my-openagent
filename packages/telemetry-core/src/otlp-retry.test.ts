import { afterEach, describe, expect, test } from "bun:test"

import { parseRetryAfter } from "./otlp-http"
import { capture, createSpoolRoot, makeTransport, recordingFetch, spoolNames } from "./otlp-test-support"

const roots: (() => void)[] = []
afterEach(() => {
  for (const cleanup of roots.splice(0)) cleanup()
})

function root(): string {
  const created = createSpoolRoot("telemetry-core-retry-")
  roots.push(created.cleanup)
  return created.dir
}

function sleepRecorder() {
  const delays: number[] = []
  return { delays, sleep: async (ms: number) => void delays.push(ms) }
}

describe("OTLP retry policy", () => {
  test("#given 503 on every try #then it backs off 1,2,4,8,16 s (+jitter from the injected source) and renames the file back for later", async () => {
    // given
    const dir = root()
    const { calls, fetch } = recordingFetch(() => new Response(null, { status: 503 }))
    const { delays, sleep } = sleepRecorder()
    const transport = makeTransport(dir, { fetch, sleep, random: () => 0.5 })

    // when
    capture(transport, "feature_used", { feature: "a" })
    await transport.flush()

    // then
    expect(calls.length).toBe(6)
    expect(delays).toEqual([1_100, 2_200, 4_400, 8_800, 17_600])
    expect(spoolNames(dir).length).toBe(1)
    expect(spoolNames(dir)[0]).toMatch(/^batch-logs-[0-9a-f-]{36}\.otlp$/)
  })

  test("#given 429 with Retry-After #then the header wins over the backoff, capped at 60 s", async () => {
    // given
    const dir = root()
    const answers = [
      new Response(null, { status: 429, headers: { "retry-after": "7" } }),
      new Response(null, { status: 503, headers: { "retry-after": "120" } }),
      new Response(null, { status: 200 }),
    ]
    const { calls, fetch } = recordingFetch((_url, call) => answers[call - 1] ?? new Response(null, { status: 200 }))
    const { delays, sleep } = sleepRecorder()
    const transport = makeTransport(dir, { fetch, sleep })

    // when
    capture(transport, "feature_used", { feature: "a" })
    await transport.flush()

    // then
    expect(delays).toEqual([7_000, 60_000])
    expect(calls.length).toBe(3)
    expect(spoolNames(dir)).toEqual([])
    expect(parseRetryAfter(new Date(Date.now() + 30_000).toUTCString(), Date.now())).toBeLessThanOrEqual(30_000)
  })

  test("#given a network error then 200 #then the batch is retried and delivered once", async () => {
    // given
    const dir = root()
    let call = 0
    const { delays, sleep } = sleepRecorder()
    const transport = makeTransport(dir, {
      sleep,
      fetch: async () => {
        call += 1
        if (call === 1) throw new TypeError("connection reset")
        return new Response(null, { status: 200 })
      },
    })

    // when
    capture(transport, "feature_used", { feature: "a" })
    await transport.flush()

    // then
    expect(call).toBe(2)
    expect(delays).toEqual([1_000])
    expect(spoolNames(dir)).toEqual([])
  })

  for (const status of [400, 401, 413]) {
    test(`#given ${status} #then the batch is never retried, its file is deleted and its records counted as rejected`, async () => {
      // given
      const dir = root()
      const { calls, fetch } = recordingFetch(() => new Response(null, { status }))
      const transport = makeTransport(dir, { fetch })

      // when
      for (const feature of ["a", "b", "c"]) capture(transport, "feature_used", { feature })
      await transport.flush()

      // then
      expect(calls.length).toBe(1)
      expect(spoolNames(dir)).toEqual([])
      expect(transport.droppedEvents()).toBe(3)
    })
  }

  test("#given 200 on /v1/logs and 503 on /v1/traces #then only the logs file is deleted and the traces file is renamed back and resent later", async () => {
    // given
    const dir = root()
    let tracesUp = false
    const { calls, fetch } = recordingFetch(
      (url) => new Response(null, { status: url.endsWith("/v1/traces") && !tracesUp ? 503 : 200 }),
    )
    const transport = makeTransport(dir, { fetch })
    capture(transport, "feature_used", { feature: "a" })
    transport.tracer.startSpan("omo.turn").end()

    // when
    await transport.flush()
    const afterFirst = spoolNames(dir)
    tracesUp = true
    await transport.flush()

    // then
    expect(afterFirst.length).toBe(1)
    expect(afterFirst[0]).toMatch(/^batch-traces-[0-9a-f-]{36}\.otlp$/)
    expect(calls.filter((c) => c.url.endsWith("/v1/logs")).length).toBe(1)
    expect(calls.filter((c) => c.url.endsWith("/v1/traces")).length).toBe(7)
    expect(spoolNames(dir)).toEqual([])
  }, 30_000)

  describe("while the collector is down", () => {
    const TRIES = 6
    const start = (dir: string, respond: (body: Uint8Array) => number) => {
      let clock = Date.now()
      const ticks = new Map<number, () => Promise<void>>()
      const { calls, fetch } = recordingFetch(
        (_url, call) => new Response(null, { status: respond(calls[call - 1]?.body ?? new Uint8Array()) }),
      )
      const transport = makeTransport(dir, {
        autoStart: true,
        fetch,
        nowMs: () => clock,
        scheduleEvery: (run, ms) => {
          ticks.set(ms, run)
          return { cancel: () => undefined }
        },
      })
      const passTime = async (ms: number) => {
        for (const end = clock + ms; clock < end;) {
          clock += 10_000
          await ticks.get(10_000)?.()
          await ticks.get(60_000)?.()
        }
      }
      return { calls, transport, passTime }
    }

    test("#given a batch that used up its retries #when the timers run #then it is sent again only after a pause that doubles", async () => {
      // given
      const dir = root()
      const { calls, transport, passTime } = start(dir, () => 503)
      await transport.ready
      capture(transport, "feature_used", { feature: "a" })
      await passTime(10_000)
      expect(calls.length).toBe(TRIES)

      // when / then
      await passTime(50_000)
      expect(calls.length).toBe(TRIES)
      await passTime(20_000)
      expect(calls.length).toBe(2 * TRIES)
      await passTime(100_000)
      expect(calls.length).toBe(2 * TRIES)
      await passTime(30_000)
      expect(calls.length).toBe(3 * TRIES)
      expect(spoolNames(dir).length).toBe(1)
    })

    test("#given paused timers #when the caller flushes #then the batch is sent at once, and an accepted batch ends the pause", async () => {
      // given
      const dir = root()
      let status = 503
      const { calls, transport, passTime } = start(dir, () => status)
      await transport.ready
      capture(transport, "feature_used", { feature: "a" })
      await passTime(10_000)

      // when
      await transport.flush()
      const askedDuringOutage = calls.length
      status = 200
      await transport.flush()
      capture(transport, "feature_used", { feature: "b" })
      await passTime(10_000)

      // then
      expect(askedDuringOutage).toBe(2 * TRIES)
      expect(calls.length).toBe(2 * TRIES + 2)
      expect(spoolNames(dir)).toEqual([])
    })

    test("#given a server error #when the timers run #then the batch waits out the pause, and a flush still sends it", async () => {
      // given
      const dir = root()
      const { calls, transport, passTime } = start(dir, () => 500)
      await transport.ready
      capture(transport, "feature_used", { feature: "a" })
      await passTime(10_000)

      // when
      await passTime(50_000)
      const duringPause = calls.length
      await transport.flush()

      // then
      expect(duringPause).toBe(1)
      expect(calls.length).toBe(2)
      expect(spoolNames(dir).length).toBe(1)
    })

    test("#given one batch the collector never takes #when the timers run #then the batches behind it still go out", async () => {
      // given
      const dir = root()
      let stuck: string | undefined
      const { calls, transport, passTime } = start(dir, (body) => {
        const key = Bun.hash(body).toString()
        stuck ??= key
        return key === stuck ? 503 : 200
      })
      await transport.ready
      capture(transport, "feature_used", { feature: "stuck" })
      await passTime(10_000)
      capture(transport, "feature_used", { feature: "b" })

      // when
      await passTime(80_000)

      // then
      expect(new Set(calls.map(({ body }) => Bun.hash(body).toString())).size).toBe(2)
      expect(spoolNames(dir).length).toBe(1)
    })
  })
})
