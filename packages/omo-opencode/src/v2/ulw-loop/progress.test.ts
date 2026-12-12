import { describe, expect, test } from "bun:test"
import { loopProgress } from "./progress"

function statusOf(plan: unknown) {
  return { raw: JSON.stringify({ ok: true, plan }), plan: { createdAt: undefined, aggregateComplete: false } }
}

describe("V2 ulw-loop progress", () => {
  test("#given a loop plan #when summarizing #then it counts goals and criteria and names the active goal", () => {
    // given
    const status = statusOf({
      activeGoalId: "g2",
      goals: [
        { id: "g1", title: "Parse config", status: "complete", successCriteria: [{ status: "pass" }] },
        {
          id: "g2",
          title: "Render panel",
          status: "in_progress",
          successCriteria: [{ status: "fail" }, { status: "pending" }, { status: "blocked" }, { status: "unknown" }],
        },
        { id: "g3", title: "Ship", status: "pending", successCriteria: [] },
      ],
    })

    // when
    const progress = loopProgress(status)

    // then
    expect(progress).toEqual({
      goalsDone: 1,
      goalsTotal: 3,
      pass: 1,
      fail: 1,
      pending: 2,
      blocked: 1,
      activeGoal: "Render panel",
    })
  })

  test("#given no active goal id #when summarizing #then the first in-progress, else pending, goal is active", () => {
    // when
    const pendingOnly = loopProgress(
      statusOf({ goals: [{ id: "g1", title: "First", status: "pending", successCriteria: [] }] }),
    )

    // then
    expect(pendingOnly?.activeGoal).toBe("First")
  })

  test("#given a read without a plan or with an unexpected plan shape #when summarizing #then there is no progress", () => {
    // when
    const noPlan = loopProgress({ raw: "", plan: undefined })
    const malformed = loopProgress(statusOf({ goals: "not-a-list" }))

    // then
    expect(noPlan).toBeUndefined()
    expect(malformed).toBeUndefined()
  })
})
