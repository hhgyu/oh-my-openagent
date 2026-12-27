import { describe, expect, test } from "bun:test"

import { launchSettled } from "../manager/__fixtures__/manager-fakes"
import { ParentRetiredError, type ParentPermissionMode } from "./parent-link"
import { HOST_CHILD_MODEL, startHostWorld } from "./rpc-host/__fixtures__/host-world"

function quittingParent() {
  let quit = false
  const permission: ParentPermissionMode = {
    current: () => {
      if (quit) throw new ParentRetiredError()
      return undefined
    },
    onChange: () => () => {},
  }
  return {
    permission,
    quit: () => {
      quit = true
    },
  }
}

describe("daemon child launched across a parent quit", () => {
  test("#given an open that stalls past the parent's shutdown #when it answers and the parent reopens #then the child's first prompt is admitted once", async () => {
    // given
    const world = await startHostWorld()
    const quitting = quittingParent()
    const parent = world.connect("parent-a", { parentPermission: quitting.permission })
    const release = world.host.holdReply("open_session")
    const opening = world.host.waitForCommand("open_session")
    const started = await parent.manager.start({
      prompt: "work",
      parent_session_id: "parent-a",
      depth: 1,
      execution_mode: "process",
      model: HOST_CHILD_MODEL,
    })
    if (started.kind !== "started") throw new Error(started.kind)
    await opening

    // when
    await parent.manager.settleLaunchesForShutdown?.(0)
    await parent.lifecycle.suspendOnSessionShutdown({ parentSessionId: "parent-a", reason: "quit" })
    quitting.quit()
    release()
    await launchSettled(parent.manager, started.task_id)

    // then
    expect(world.prompts()).toEqual([])

    // when
    const reopened = world.connect("parent-a")
    const prompted = world.host.waitForCommand("prompt")
    await reopened.lifecycle.reconcileOnSessionStart("parent-a")
    await prompted
    await launchSettled(reopened.manager, started.task_id)

    // then
    expect(world.prompts()).toHaveLength(1)
    await world.cleanup()
  })

  test("#given a first prompt still unanswered at the parent's shutdown #when the parent reopens #then the prompt is not sent again", async () => {
    // given
    const world = await startHostWorld()
    const parent = world.connect("parent-a")
    const release = world.host.holdReply("prompt")
    const prompting = world.host.waitForCommand("prompt")
    const started = await parent.manager.start({
      prompt: "work",
      parent_session_id: "parent-a",
      depth: 1,
      execution_mode: "process",
      model: HOST_CHILD_MODEL,
    })
    if (started.kind !== "started") throw new Error(started.kind)
    await prompting
    await parent.manager.settleLaunchesForShutdown?.(0)
    await parent.lifecycle.suspendOnSessionShutdown({ parentSessionId: "parent-a", reason: "quit" })

    // when
    const reopened = world.connect("parent-a")
    const promptedAgain = world.host.waitForCommand("prompt")
    const reconciling = reopened.lifecycle.reconcileOnSessionStart("parent-a")
    await Promise.race([reconciling, promptedAgain])
    release()
    await reconciling
    await launchSettled(reopened.manager, started.task_id)
    await launchSettled(parent.manager, started.task_id)

    // then
    const record = reopened.store.load(started.task_id)
    expect(world.prompts()).toHaveLength(1)
    expect(record?.status).toBe("error")
    expect(record?.error_message).toContain("may or may not have been delivered")
    await world.cleanup()
  })

  test("#given a launch parked before its first prompt #when the relaunch sends it #then the record already says it is being sent", async () => {
    // given
    const world = await startHostWorld()
    const quitting = quittingParent()
    const parent = world.connect("parent-a", { parentPermission: quitting.permission })
    const releaseOpen = world.host.holdReply("open_session")
    const opening = world.host.waitForCommand("open_session")
    const started = await parent.manager.start({
      prompt: "work",
      parent_session_id: "parent-a",
      depth: 1,
      execution_mode: "process",
      model: HOST_CHILD_MODEL,
    })
    if (started.kind !== "started") throw new Error(started.kind)
    await opening
    await parent.manager.settleLaunchesForShutdown?.(0)
    await parent.lifecycle.suspendOnSessionShutdown({ parentSessionId: "parent-a", reason: "quit" })
    quitting.quit()
    releaseOpen()
    await launchSettled(parent.manager, started.task_id)
    const releasePrompt = world.host.holdReply("prompt")
    const prompting = world.host.waitForCommand("prompt")
    const reopened = world.connect("parent-a")

    // when
    const relaunching = reopened.lifecycle.reconcileOnSessionStart("parent-a")
    await prompting

    // then
    expect(reopened.store.load(started.task_id)?.last_effect_id).toStartWith(`${started.task_id}:0:`)
    releasePrompt()
    await relaunching
    await launchSettled(reopened.manager, started.task_id)
    await world.cleanup()
  })
})
