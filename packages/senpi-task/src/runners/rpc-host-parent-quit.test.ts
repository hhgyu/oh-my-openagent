import { describe, expect, test } from "bun:test"

import { launchSettled } from "../manager/__fixtures__/manager-fakes"
import { ParentRetiredError, type ParentPermissionMode } from "./parent-link"
import { HOST_CHILD_MODEL, startHostWorld } from "./rpc-host/__fixtures__/host-world"

describe("daemon child launched across a parent quit", () => {
  test("#given an open that stalls past the parent's shutdown #when it answers and the parent reopens #then the child's first prompt is admitted once", async () => {
    // given
    const world = await startHostWorld()
    let quit = false
    const permission: ParentPermissionMode = {
      current: () => {
        if (quit) throw new ParentRetiredError()
        return undefined
      },
      onChange: () => () => {},
    }
    const parent = world.connect("parent-a", { parentPermission: permission })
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
    quit = true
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
})
