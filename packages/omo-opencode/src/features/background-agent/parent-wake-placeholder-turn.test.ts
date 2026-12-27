import { describe, expect, test } from "bun:test"
import { messageUpdatedInfoHasParentWakeOutput } from "./message-updated-parent-wake-output"
import type { PendingParentWake } from "./parent-wake-dedupe"
import { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import { ParentWakeSessionInspector } from "./parent-wake-session-inspector"
import { handleDispatchedParentWakeWindowElapsed } from "./parent-wake-window-recovery"

const DISPATCHED_AT = 100_000
const PLACEHOLDER = { info: { role: "assistant", time: { created: DISPATCHED_AT + 1 } }, parts: [] }

function createDispatchedWake() {
  const tracker = new ParentWakeDispatchedTracker({
    failureRequeueWindowMs: 60_000,
    onFailureRequeueWindowElapsed: () => {},
  })
  const inspector = new ParentWakeSessionInspector(
    { session: { messages: async () => ({ data: [PLACEHOLDER] }) } },
    {
      directory: "/tmp/test-omo",
      acceptedMessageSkewMs: 100,
      toolCallDeferMaxMs: 5_000,
      userMessageInProgressWindowMs: 0,
    },
  )
  tracker.trackWake("parent", { promptContext: {}, shouldReply: true, notifications: ["done"] }, DISPATCHED_AT)
  const requeued: PendingParentWake[] = []
  const elapse = async (parentActive: boolean, duringStatusRead: () => void = () => {}) => {
    const wake = tracker.getWake("parent")
    if (!wake) return
    await handleDispatchedParentWakeWindowElapsed({
      sessionID: "parent",
      wake,
      dispatchedTracker: tracker,
      sessionInspector: inspector,
      isParentActive: async () => {
        duringStatusRead()
        return parentActive
      },
      requeueWake: (latest) => requeued.push(latest),
      scheduleFlush: () => {},
    })
  }
  return { tracker, requeued, elapse }
}

describe("parent wake answered only by an empty placeholder turn", () => {
  test("#given the parent is still busy #when the recovery window elapses #then the wake is kept without a resend", async () => {
    // given
    const { tracker, requeued, elapse } = createDispatchedWake()

    // when
    await elapse(true)

    // then
    expect(tracker.getWake("parent")?.dispatchedAt).toBe(DISPATCHED_AT)
    expect(requeued).toHaveLength(0)
    tracker.shutdown()
  })

  test("#given the parent went idle #when the recovery window elapses #then the wake is resent once", async () => {
    // given
    const { tracker, requeued, elapse } = createDispatchedWake()

    // when
    await elapse(false)
    const [first] = requeued
    if (first) tracker.trackWake("parent", first, DISPATCHED_AT)
    await elapse(false)

    // then
    expect(requeued).toHaveLength(1)
    expect(tracker.getWake("parent")).toBeUndefined()
    tracker.shutdown()
  })

  test("#given output arrives while the parent status is read #when the window elapses #then nothing is resent", async () => {
    // given
    const { tracker, requeued, elapse } = createDispatchedWake()

    // when
    await elapse(false, () => tracker.clearWake("parent"))

    // then
    expect(requeued).toHaveLength(0)
    tracker.shutdown()
  })

  test("#given the host only announced the placeholder #when its update arrives #then it is not treated as output", () => {
    expect(messageUpdatedInfoHasParentWakeOutput({ role: "assistant" }, "assistant")).toBe(false)
    expect(messageUpdatedInfoHasParentWakeOutput({ role: "assistant", finish: "stop" }, "assistant")).toBe(true)
  })
})
