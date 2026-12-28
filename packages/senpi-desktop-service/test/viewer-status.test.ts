import { afterEach, describe, expect, it, vi } from "vitest"
import { DesktopService } from "../src/service/service"
import { GRACE_MS, VIEWER_STATUS_WAIT_MS } from "../src/service/timeouts"
import { exitOf, fakeEngineFactory, rejectionOf, type SpawnLog } from "./harness"

// Every case waits on real child-process I/O; the guard only catches a hang, it never times behavior.
const HANG_GUARD = { timeout: 30_000 }
// Only the service's own timers are faked, so no heartbeat runs unless a case advances the clock.
const TIMERS: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
}

const services: DesktopService[] = []

async function openedOver(log: SpawnLog): Promise<DesktopService> {
  const service = new DesktopService({ createChild: log.factory })
  services.push(service)
  await service.open({})
  return service
}

/** The engine dies and the next call starts another; resolves with the methods that child was sent first. */
async function restarted(service: DesktopService, log: SpawnLog): Promise<readonly string[]> {
  await rejectionOf(service.call("windows", { fake: "exit" }))
  await exitOf(log.children[0])
  await service.call("displays", {})
  return log.requests.flatMap((request) => (request.child === 1 ? [request.method] : []))
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(services.splice(0).map((service) => service.close()))
})

describe("DesktopService viewer status", HANG_GUARD, () => {
  it("has no viewer status from an engine that answers -32601 for session.viewerStatus", async () => {
    // Given
    const log = fakeEngineFactory({ FAKE_ENGINE_PICTURE_STATE: "unsupported" })
    const service = await openedOver(log)

    // When
    const status = await service.viewerStatus()

    // Then
    expect({ status, asked: (await log.nthRequest("session.viewerStatus", 1)).method }).toEqual({
      status: undefined,
      asked: "session.viewerStatus",
    })
  })

  it("sends no viewer status read for a tool call that was already aborted", async () => {
    // Given
    const log = fakeEngineFactory()
    const service = await openedOver(log)

    // When
    const status = await service.viewerStatus(AbortSignal.abort())

    // Then
    expect({ status, sent: log.requests.some((request) => request.method === "session.viewerStatus") }).toEqual({
      status: undefined,
      sent: false,
    })
  })

  it("settles an in-flight viewer status read with no status when the tool call aborts", async () => {
    // Given: the engine holds the read, so only the abort can settle it.
    vi.useFakeTimers(TIMERS)
    const log = fakeEngineFactory({ FAKE_ENGINE_STALL: "session.viewerStatus" })
    const service = await openedOver(log)
    const abort = new AbortController()
    const pending = service.viewerStatus(abort.signal)
    await log.nthRequest("session.viewerStatus", 1)

    // When
    abort.abort()

    // Then
    expect(await pending).toBeUndefined()
  })

  it.each(["abort", "wait limit"])("keeps an engine that is slow to answer the read past the %s", async (end) => {
    // Given
    vi.useFakeTimers(TIMERS)
    const log = fakeEngineFactory({ FAKE_ENGINE_STALL: "session.viewerStatus" })
    const service = await openedOver(log)
    const abort = new AbortController()
    const settled = service.viewerStatus(abort.signal).then(
      (status) => ({ status }),
      (error: unknown) => ({ code: Reflect.get(Object(error), "code") }),
    )
    await log.nthRequest("session.viewerStatus", 1)

    // When
    if (end === "abort") abort.abort()
    await vi.advanceTimersByTimeAsync(VIEWER_STATUS_WAIT_MS)
    const outcome = await settled
    await vi.advanceTimersByTimeAsync(GRACE_MS)
    const next = await service.call("displays", {})

    // Then
    expect(outcome).toEqual(end === "abort" ? { status: undefined } : { code: "Timeout" })
    expect(next).toMatchObject({ pid: log.children[0]?.pid })
    expect(log.kills()).toBe(0)
  })

  it("keeps a user's stop the read reported when the engine dies before its heartbeat announced it", async () => {
    // Given
    vi.useFakeTimers(TIMERS)
    const log = fakeEngineFactory()
    const service = await openedOver(log)
    await service.call("windows", { fake: "chord" })

    // When
    await service.viewerStatus()
    const replayed = await restarted(service, log)

    // Then
    expect(replayed).toContain("stopPath.stop")
  })

  it("keeps a user's stop that a read answered only after the tool call was aborted", async () => {
    // Given
    vi.useFakeTimers(TIMERS)
    const log = fakeEngineFactory({ FAKE_ENGINE_STALL: "session.viewerStatus" })
    const service = await openedOver(log)
    await service.call("windows", { fake: "chord" })
    const abort = new AbortController()
    const pending = service.viewerStatus(abort.signal)
    await log.nthRequest("session.viewerStatus", 1)
    abort.abort()
    await pending

    // When: the late reply arrives before the next call's
    await service.call("windows", { fake: "release" })
    await service.call("displays", {})
    const replayed = await restarted(service, log)

    // Then
    expect(replayed).toContain("stopPath.stop")
  })

  it.each(["a status read", "a refused input"])(
    "does not bring a stop back from %s answered after the resume",
    async (late) => {
      // Given: the engine took the request while it was stopped, and the user resumed before its answer arrived
      vi.useFakeTimers(TIMERS)
      const log = fakeEngineFactory({ FAKE_ENGINE_STALL: "session.viewerStatus" })
      const service = await openedOver(log)
      await service.stop()
      const pending =
        late === "a status read" ? service.viewerStatus() : rejectionOf(service.call("click", { fake: "refused" }))
      await log.nthRequest(late === "a status read" ? "session.viewerStatus" : "click", 1)
      await service.resume()

      // When
      await service.call("windows", { fake: "release" })
      await pending
      const replayed = await restarted(service, log)

      // Then
      expect(replayed).toContain("session.open")
      expect(replayed).not.toContain("stopPath.stop")
    },
  )

  it("keeps a second stop that refused an input sent before the resume", async () => {
    // Given
    vi.useFakeTimers(TIMERS)
    const log = fakeEngineFactory()
    const service = await openedOver(log)
    await service.stop()
    const refused = rejectionOf(service.call("click", { fake: "refused" }))
    await log.nthRequest("click", 1)
    await service.resume()
    await service.call("displays", {})
    await service.call("windows", { fake: "chord" })

    // When
    await service.call("windows", { fake: "release" })
    await refused
    await service.call("displays", {})
    const replayed = await restarted(service, log)

    // Then
    expect(replayed).toContain("stopPath.stop")
  })

  it("keeps a second stop announced together with the reply to the resume", async () => {
    // Given
    vi.useFakeTimers(TIMERS)
    const log = fakeEngineFactory({ FAKE_ENGINE_CHORD_AFTER_RESUME: "1" })
    const service = await openedOver(log)
    await service.stop()

    // When: the engine answers nothing after that write
    await service.resume()
    log.children[0]?.kill()
    await exitOf(log.children[0])
    await service.call("displays", {})
    const replayed = log.requests.flatMap((request) => (request.child === 1 ? [request.method] : []))

    // Then
    expect(replayed).toContain("stopPath.stop")
  })

  it("does not bring a stop back from an input refused before the resume and answered during the close", async () => {
    // Given
    vi.useFakeTimers(TIMERS)
    const log = fakeEngineFactory()
    const service = await openedOver(log)
    await service.stop()
    const refused = rejectionOf(service.call("click", { fake: "refused" }))
    await log.nthRequest("click", 1)
    await service.resume()

    // When
    await service.close()
    await refused
    await service.open({})

    // Then
    const reopened = log.requests.flatMap((request) => (request.child === 1 ? [request.method] : []))
    expect(reopened).toEqual(["engine.hello", "session.open"])
  })

  it("does not bring a stop back from a stop path read that was answered right before the resume", async () => {
    // Given
    vi.useFakeTimers(TIMERS)
    const log = fakeEngineFactory({ FAKE_ENGINE_STALL: "stopPath.status" })
    const service = await openedOver(log)
    await service.stop()
    const read = service.stopPathStatus()
    await log.nthRequest("stopPath.status", 1)

    // When
    await service.resume()
    const before = await read
    const replayed = await restarted(service, log)

    // Then
    expect(before.suspended).toBe(true)
    expect(replayed).toContain("session.open")
    expect(replayed).not.toContain("stopPath.stop")
  })
})
