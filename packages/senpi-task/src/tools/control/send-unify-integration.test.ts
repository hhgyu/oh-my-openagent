import { afterEach, describe, expect, test } from "bun:test"

import { baseSpec, cleanupProjects, makeManager } from "../../manager/__fixtures__/manager-fakes"
import { InputConflictError } from "../../runners/input-effects"
import { runTaskOutput } from "../output/output"
import { runTaskSend } from "./send"

afterEach(cleanupProjects)

describe("task_send unified resident revive integration", () => {
  test("#given a completed resident child #when task_send sends another message #then the revived turn completes", async () => {
    const { manager, inProcess } = makeManager({})
    const started = await manager.start(baseSpec({ parent_session_id: "p1", name: "alpha" }))
    if (started.kind !== "started") throw new Error("expected started")
    const fake = inProcess.handles.get(started.task_id)
    if (fake === undefined) throw new Error("expected fake handle")

    const firstTurnSettled = fake.handle.waitForOutcome()
    fake.settle({ status: "completed", finalResponse: "first response" })
    await firstTurnSettled

    const completedResident = manager.get(started.task_id)
    expect(completedResident?.status).toBe("completed")
    expect(completedResident?.residency_state).toBe("resident")

    const revived = await runTaskSend(manager, { to: started.task_id, message: "finish with new answer" }, "p1")

    expect(revived.details.kind).toBe("revived")
    const revivedTurnSettled = fake.handle.waitForOutcome()
    fake.settle({ status: "completed", finalResponse: "revived final response" })
    await revivedTurnSettled
    const completed = await manager.waitFor(started.task_id)
    expect(completed.status).toBe("completed")
    expect(completed.final_response).toBe("revived final response")
  })

  test.each([
    ["the child refuses it", new Error("No API key configured")],
    ["its input id conflicts", new InputConflictError("st_input")],
  ])(
    "#given a completed resident child #when task_send sends a message and %s #then task_output still has the result",
    async (_case, refusal) => {
      const { manager, inProcess } = makeManager({})
      const started = await manager.start(baseSpec({ parent_session_id: "p1", name: "alpha" }))
      if (started.kind !== "started") throw new Error("expected started")
      const fake = inProcess.handles.get(started.task_id)
      if (fake === undefined) throw new Error("expected fake handle")
      fake.settle({ status: "completed", finalResponse: "first response" })
      await manager.waitFor(started.task_id)
      const followUp = fake.handle.followUp
      fake.handle.followUp = () => Promise.reject(refusal)

      const refused = await runTaskSend(manager, { to: started.task_id, message: "one more" }, "p1")

      expect(refused.details.kind).not.toBe("revived")
      const output = await runTaskOutput({ manager, stateDir: "unused" }, { task_id: started.task_id }, "p1")
      expect(JSON.stringify(output)).toContain("first response")
      expect(manager.get(started.task_id)?.status).toBe("completed")

      // The refused run's epoch is spent; a later message still starts a new one.
      fake.handle.followUp = followUp
      const revived = await runTaskSend(manager, { to: started.task_id, message: "again" }, "p1")
      expect(revived.details.kind).toBe("revived")
      fake.settle({ status: "completed", finalResponse: "second response" })
      expect((await manager.waitFor(started.task_id)).final_response).toBe("second response")
    },
  )
})
