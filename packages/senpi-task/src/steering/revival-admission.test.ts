import { afterEach, describe, expect, test } from "bun:test"

import { cleanupSteering, makeFakeHandle, makeHarness } from "./__fixtures__/steering-fakes"
import type { SteeringPort } from "./types"

afterEach(cleanupSteering)

// A finished resident child whose revival message is still waiting to be admitted.
function admitting(port: Partial<SteeringPort> = {}) {
  const harness = makeHarness(port)
  const { task_id } = harness.seedRecord()
  harness.store.transition(task_id, { type: "start", timestamp: new Date().toISOString() })
  harness.store.transition(task_id, { type: "complete", timestamp: new Date().toISOString(), final_response: "done" })
  const admission = Promise.withResolvers<undefined>()
  const child = makeFakeHandle(task_id, "in-process", { followUpGates: [admission.promise] })
  harness.setLive(task_id, child.handle)
  const first = harness.engine.sendToTask({ idOrName: task_id, message: "one" })
  const send = () => harness.engine.sendToTask({ idOrName: task_id, message: "two" })
  return { harness, task_id, child, admission, first, send }
}

describe("a send behind a revival whose first message is not yet admitted", () => {
  test("#given the first message is refused #when the later send resumes #then it revives the restored run itself", async () => {
    // given
    const { harness, task_id, child, admission, first, send } = admitting()
    const second = send()

    // when
    admission.reject(new Error("No API key configured"))

    // then
    expect(await first).toMatchObject({ kind: "not_continuable" })
    const outcome = await second
    expect(outcome).toMatchObject({ kind: "revived" })
    expect(child.followUpCalls).toEqual(["one", "two"])
    expect(harness.store.load(task_id)?.status).toBe("running")
  })

  test("#given the first message is admitted #when the later send resumes #then it joins that run", async () => {
    // given
    const { child, admission, first, send } = admitting()
    const second = send()
    expect(child.followUpCalls).toEqual(["one"])

    // when
    admission.resolve(undefined)

    // then
    expect(await first).toMatchObject({ kind: "revived", run_epoch: 1 })
    expect(await second).toMatchObject({ kind: "steered" })
    expect(child.followUpCalls).toEqual(["one", "two"])
  })

  test("#given the task is cancelled meanwhile #when the later send resumes #then nothing is delivered", async () => {
    // given
    const { harness, task_id, child, admission, first, send } = admitting()
    const second = send()
    await harness.engine.cancelTask(task_id)

    // when
    admission.reject(new DOMException("stopped", "AbortError"))

    // then
    await first
    expect(await second).toMatchObject({ kind: "not_continuable" })
    expect(child.followUpCalls).toEqual(["one"])
    expect(harness.store.load(task_id)?.status).toBe("cancelled")
  })

  test("#given the first message is never decided #when the wait runs out #then the later send is refused", async () => {
    // given
    const { child, send } = admitting({ admissionDeadline: () => Promise.resolve() })

    // when
    const outcome = await send()

    // then
    expect(outcome).toMatchObject({ kind: "admission_refused", reason: "revival_in_progress" })
    expect(child.followUpCalls).toEqual(["one"])
  })
})
