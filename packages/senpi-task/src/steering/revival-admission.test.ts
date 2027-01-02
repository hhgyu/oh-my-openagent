import { afterEach, describe, expect, test } from "bun:test"

import { InputUncertainError } from "../runners/input-effects"
import { HostSessionUnresponsiveError } from "../runners/rpc-host/session-wire"
import { bounded } from "../lifecycle/__fixtures__/live-parent-clock"
import { cleanupSteering, makeFakeHandle, makeHarness } from "./__fixtures__/steering-fakes"

afterEach(cleanupSteering)

function revivingWithTwoSends() {
  const harness = makeHarness({ slots: 1 })
  const { task_id } = harness.seedRecord()
  harness.store.transition(task_id, { type: "start", timestamp: new Date().toISOString() })
  harness.store.transition(task_id, { type: "complete", timestamp: new Date().toISOString(), final_response: "done" })
  const one = Promise.withResolvers<undefined>()
  const two = Promise.withResolvers<undefined>()
  const child = makeFakeHandle(task_id, "in-process", { followUpGates: [one.promise, two.promise] })
  harness.setLive(task_id, child.handle)
  const first = harness.engine.sendToTask({ idOrName: task_id, message: "one" })
  const second = harness.engine.sendToTask({ idOrName: task_id, message: "two" })
  const refused = () => new Error("No API key configured")
  const record = () => harness.store.load(task_id)
  return { harness, task_id, child, one, two, first, second, refused, record }
}

function shutDownParent({ harness, task_id }: ReturnType<typeof revivingWithTwoSends>): void {
  harness.store.mutate(task_id, (current) => ({ ...current, residency_state: "persisted_only" }))
  harness.clearLive(task_id)
}

describe("a refused first message of a revival with a second send behind it", () => {
  test("#given the second was accepted first #when the first is refused #then the new run stays and is tracked", async () => {
    // given
    const run = revivingWithTwoSends()
    run.two.resolve(undefined)
    expect(await run.second).toMatchObject({ kind: "steered" })

    // when
    run.one.reject(run.refused())

    // then
    expect(await run.first).toMatchObject({ kind: "not_continuable" })
    expect(run.record()).toMatchObject({ status: "running", notification: { run_epoch: 1 } })
    expect(run.harness.reviveCalls).toEqual([run.task_id])
  })

  test("#given the second is still on its way and a task waits for a slot #when the first is refused and the second then accepted #then the run keeps its slot", async () => {
    // given
    const run = revivingWithTwoSends()
    const waiter = run.harness.waitForSlot()
    run.one.reject(run.refused())
    expect(await run.first).toMatchObject({ kind: "not_continuable" })

    // when
    run.two.resolve(undefined)

    // then
    expect(await run.second).toMatchObject({ kind: "steered" })
    expect(run.child.abortCalls).toEqual([])
    expect(waiter.taken).toBe(false)
    expect(run.record()).toMatchObject({ status: "running", notification: { run_epoch: 1 } })
    expect(run.harness.reviveCalls).toEqual([run.task_id])
  })

  test("#given both are refused #when the second is refused last #then the finished run comes back", async () => {
    // given
    const run = revivingWithTwoSends()
    const waiter = run.harness.waitForSlot()
    run.one.reject(run.refused())
    await run.first
    expect(waiter.taken).toBe(false)

    // when
    run.two.reject(run.refused())

    // then
    await expect(run.second).rejects.toThrow("No API key configured")
    expect(waiter.taken).toBe(true)
    expect(run.record()).toMatchObject({ status: "completed", final_response: "done", notification: { run_epoch: 0 } })
    expect(run.harness.reviveCalls).toEqual([])
  })

  test("#given both are refused #when the second is refused first #then the finished run comes back", async () => {
    // given
    const run = revivingWithTwoSends()
    run.two.reject(run.refused())
    await expect(run.second).rejects.toThrow("No API key configured")

    // when
    run.one.reject(run.refused())

    // then
    await run.first
    expect(run.record()).toMatchObject({ status: "completed", final_response: "done", notification: { run_epoch: 0 } })
  })

  test("#given the parent shut down while both were on their way #when both settle #then nothing is tracked or sent again", async () => {
    // given
    const run = revivingWithTwoSends()
    shutDownParent(run)

    // when
    run.one.reject(run.refused())
    await run.first
    run.two.resolve(undefined)
    await run.second

    // then
    expect(run.child.followUpCalls).toEqual(["one", "two"])
    expect(run.record()?.residency_state).toBe("persisted_only")
    expect(run.harness.reviveCalls).toEqual([])
  })

  test("#given the second was queued for a busy host #when the first is refused #then the queued message still runs", async () => {
    // given
    const run = revivingWithTwoSends()
    run.two.reject(new HostSessionUnresponsiveError())
    expect(await run.second).toMatchObject({ kind: "queued" })

    // when
    run.one.reject(run.refused())
    await run.first

    // then
    expect(run.child.followUpCalls).toEqual(["one", "two", "two"])
    expect(run.record()).toMatchObject({ status: "running", notification: { run_epoch: 1 } })
  })

  test("#given the second may have been delivered #when the first is refused #then the new run stays", async () => {
    // given
    const run = revivingWithTwoSends()
    run.two.reject(new InputUncertainError("effect-2", new Error("connection lost")))
    expect(await run.second).toMatchObject({ kind: "uncertain" })

    // when
    run.one.reject(run.refused())
    await run.first

    // then
    expect(run.record()).toMatchObject({ status: "running", notification: { run_epoch: 1 } })
    expect(run.harness.reviveCalls).toEqual([run.task_id])
  })
})

describe("a queued message still draining into a revived run", () => {
  test("#given an entry left over from the previous run #when the first message is refused and the entry then accepted #then the run keeps its slot", async () => {
    // given
    const harness = makeHarness({ slots: 1 })
    const { task_id } = harness.seedRecord()
    harness.store.transition(task_id, { type: "start", timestamp: new Date().toISOString() })
    harness.store.transition(task_id, { type: "complete", timestamp: new Date().toISOString(), final_response: "done" })
    harness.store.mutate(task_id, (record) => ({
      ...record,
      pending_steering: [{ id: "ps-left", message: "left over", deliver_as: "followUp" as const }],
    }))
    const first = Promise.withResolvers<undefined>()
    const leftOver = Promise.withResolvers<undefined>()
    const draining = Promise.withResolvers<undefined>()
    let followUps = 0
    const child = makeFakeHandle(task_id, "in-process", {
      followUpGates: [first.promise, leftOver.promise],
      onFollowUpStart: () => {
        if (++followUps === 2) draining.resolve(undefined)
      },
    })
    harness.setLive(task_id, child.handle)
    const revival = harness.engine.sendToTask({ idOrName: task_id, message: "one" })
    const drain = harness.engine.notifyStarted(task_id)
    await bounded(draining.promise)
    const waiter = harness.waitForSlot()
    first.reject(new Error("No API key configured"))
    expect(await revival).toMatchObject({ kind: "not_continuable" })

    // when
    leftOver.resolve(undefined)
    await drain

    // then
    expect(waiter.taken).toBe(false)
    expect(child.abortCalls).toEqual([])
    expect(harness.store.load(task_id)).toMatchObject({ status: "running", notification: { run_epoch: 1 } })
  })
})

describe("a message sent while an interrupt is still stopping the child", () => {
  test("#given the abort has not returned #when a message is sent #then it is refused as retryable, and accepted afterwards", async () => {
    // given
    const harness = makeHarness()
    const { task_id } = harness.seedRecord()
    harness.store.transition(task_id, { type: "start", timestamp: new Date().toISOString() })
    const aborting = Promise.withResolvers<undefined>()
    const child = makeFakeHandle(task_id, "in-process", { abortGate: aborting.promise })
    harness.setLive(task_id, child.handle)
    const interrupt = harness.engine.interruptTask(task_id)

    // when
    const early = await harness.engine.sendToTask({ idOrName: task_id, message: "next" })

    // then
    expect(early).toMatchObject({ kind: "unresponsive", retryable: true })
    expect(child.followUpCalls).toEqual([])
    aborting.resolve(undefined)
    expect(await interrupt).toMatchObject({ kind: "interrupted" })
    expect(await harness.engine.sendToTask({ idOrName: task_id, message: "next" })).toMatchObject({ kind: "revived" })
  })

  test("#given the abort outlives the interrupt's budget #when a message is sent #then it is refused until the abort returns", async () => {
    // given
    const harness = makeHarness({ abortDeadline: () => Promise.resolve() })
    const { task_id } = harness.seedRecord()
    harness.store.transition(task_id, { type: "start", timestamp: new Date().toISOString() })
    const aborting = Promise.withResolvers<undefined>()
    const child = makeFakeHandle(task_id, "in-process", { abortGate: aborting.promise })
    const abort = child.handle.abort
    let stopped: Promise<void> | undefined
    child.handle.abort = () => (stopped = abort())
    harness.setLive(task_id, child.handle)
    expect(await harness.engine.interruptTask(task_id)).toMatchObject({ kind: "interrupted" })

    // when
    const early = await harness.engine.sendToTask({ idOrName: task_id, message: "next" })

    // then
    expect(early).toMatchObject({ kind: "unresponsive", retryable: true })
    expect(child.followUpCalls).toEqual([])
    aborting.resolve(undefined)
    await stopped
    expect(await harness.engine.sendToTask({ idOrName: task_id, message: "next" })).toMatchObject({ kind: "revived" })
  })

  test("#given a stalled abort's child was replaced by a reopened one #when a message is sent #then the new child takes it", async () => {
    // given
    const harness = makeHarness({ abortDeadline: () => Promise.resolve() })
    const { task_id } = harness.seedRecord()
    harness.store.transition(task_id, { type: "start", timestamp: new Date().toISOString() })
    const stalled = Promise.withResolvers<undefined>()
    harness.setLive(task_id, makeFakeHandle(task_id, "in-process", { abortGate: stalled.promise }).handle)
    await harness.engine.interruptTask(task_id)
    const reopened = makeFakeHandle(task_id, "in-process")
    harness.setLive(task_id, reopened.handle)

    // when
    const sent = await harness.engine.sendToTask({ idOrName: task_id, message: "next" })

    // then
    expect(sent).toMatchObject({ kind: "revived" })
    expect(reopened.followUpCalls).toEqual(["next"])
  })

  test("#given abort throws before returning a promise #when a message is sent afterwards #then it is not refused", async () => {
    // given
    const harness = makeHarness()
    const { task_id } = harness.seedRecord()
    harness.store.transition(task_id, { type: "start", timestamp: new Date().toISOString() })
    const child = makeFakeHandle(task_id, "in-process")
    child.handle.abort = () => {
      throw new Error("transport closed")
    }
    harness.setLive(task_id, child.handle)
    await expect(harness.engine.interruptTask(task_id)).rejects.toThrow("transport closed")

    // when
    const sent = await harness.engine.sendToTask({ idOrName: task_id, message: "next" })

    // then
    expect(sent).toMatchObject({ kind: "revived" })
  })
})
