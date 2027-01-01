import { describe, expect, test } from "bun:test"
import { createIdleContinuationChain, IDLE_CONTINUATION_RANK } from "../hooks/idle-continuation-chain"
import {
  ULW_LOOP_CONTINUATION_PROMPT,
  ULW_LOOP_STALE_STOP_NOTICE,
  ULW_LOOP_STEERING_REMINDER,
  type ClassifiedLoopStatus,
} from "@oh-my-opencode/omo-codex/ulw-loop-session-sdk/loop-continuation"
import { registerUlwLoop } from "./component"
import { activeLoop, fakeUlwLoopHost, NO_LOOP } from "./test-support"

function setup(read: (sessionID: string) => ClassifiedLoopStatus, deferTo?: (sessionID: string) => boolean) {
  const fake = fakeUlwLoopHost()
  const reads: string[] = []
  const registered = registerUlwLoop(fake.host, {
    skillFile: null,
    ...(deferTo && { deferTo }),
    readStatus: async (_cwd, sessionID) => {
      reads.push(sessionID)
      return read(sessionID)
    },
  })
  return { ...fake, reads, registered }
}

const STATUS_CELL = { input: { code: "print(await agentToolkit.status())" } }
const cellCalls = (toolCalls: readonly unknown[]) => ({
  ...STATUS_CELL,
  result: { metadata: { nativeEval: { toolCalls } } },
})

describe("V2 ulw-loop component", () => {
  test.each([
    ["edited a file", "edit", {}],
    ["worked in an eval cell", "eval", { input: { code: "await build()" } }],
    ["edited beside the status read", "eval", cellCalls([{ name: "edit", ok: true }])],
  ])("#given an unchanged status #when the turn %s #then the loop goes on", async (_name, tool, outcome) => {
    // given
    const { idle, toolRan, synthetic, notices, registered } = setup(() => activeLoop("plan-1"))
    const dispose = await registered
    await idle("ses_a")
    // when
    await toolRan("ses_a", tool, outcome)
    await idle("ses_a")
    // then
    expect(synthetic).toHaveLength(2)
    expect(notices).toEqual([])
    await dispose()
  })

  test.each([
    ["only read the status", "eval", STATUS_CELL],
    ["failed to edit", "edit", { status: "error" }],
    ["failed to edit beside the status read", "eval", cellCalls([{ name: "edit", ok: false }])],
  ])(
    "#given an unchanged status #when the turn %s #then the loop stops and says so once",
    async (_n, tool, outcome) => {
      // given
      const { idle, toolRan, synthetic, notices, registered } = setup(() => activeLoop("plan-1"))
      const dispose = await registered
      await idle("ses_a")
      // when
      await toolRan("ses_a", tool, outcome)
      await idle("ses_a")
      await idle("ses_a")
      // then
      expect(synthetic).toHaveLength(1)
      expect(notices).toEqual([{ sessionID: "ses_a", text: ULW_LOOP_STALE_STOP_NOTICE }])
      await dispose()
    },
  )

  test.each(["failed", "interrupted"])(
    "#given an unchanged status #when a turn that worked ends %s #then its work does not carry over",
    async (ending) => {
      // given
      const { idle, toolRan, event, synthetic, registered } = setup(() => activeLoop("plan-1"))
      const dispose = await registered
      await idle("ses_a")
      // when
      await toolRan("ses_a", "edit")
      await event(`session.execution.${ending}`, "ses_a")
      await idle("ses_a")
      // then
      expect(synthetic).toHaveLength(1)
      await dispose()
    },
  )

  test("#given an unchanged status #when a turn that worked is left to another continuation #then its work does not carry over", async () => {
    // given
    let deferred = false
    const { idle, toolRan, synthetic, registered } = setup(
      () => activeLoop("plan-1"),
      () => deferred,
    )
    const dispose = await registered
    await idle("ses_a")
    // when
    deferred = true
    await toolRan("ses_a", "edit")
    await idle("ses_a")
    deferred = false
    await idle("ses_a")
    // then
    expect(synthetic).toHaveLength(1)
    await dispose()
  })

  test("#given an unchanged status #when a higher-ranked continuation takes a turn that worked #then its work does not carry over", async () => {
    // given
    const fake = fakeUlwLoopHost()
    const chain = createIdleContinuationChain()
    let goalContinues = false
    chain.add(IDLE_CONTINUATION_RANK.goal, async () => goalContinues)
    const dispose = await registerUlwLoop(fake.host, {
      skillFile: null,
      idle: chain,
      readStatus: async () => activeLoop("plan-1"),
    })
    await chain.register(fake.host.session)
    await fake.idle("ses_a")
    // when
    goalContinues = true
    await fake.toolRan("ses_a", "edit")
    await fake.idle("ses_a")
    goalContinues = false
    await fake.idle("ses_a")
    // then
    expect(fake.synthetic).toHaveLength(1)
    await dispose()
  })

  test("#given an active incomplete loop #when the session settles #then one hidden steer continuation resumes that session", async () => {
    // given
    const { idle, synthetic, emitted, registered } = setup(() => activeLoop("plan-1"))
    const dispose = await registered

    // when
    await idle("ses_a")

    // then
    expect(synthetic).toEqual([
      expect.objectContaining({
        sessionID: "ses_a",
        text: ULW_LOOP_CONTINUATION_PROMPT,
        delivery: "steer",
        resume: true,
        id: expect.stringMatching(/^msg_omo_ulw_[0-9a-f]+$/),
      }),
    ])
    expect(emitted).toEqual([{ sessionID: "ses_a", active: true }])
    await dispose()
  })

  test("#given an active loop with a plan #when the session settles #then the footer status carries its progress", async () => {
    // given
    const raw = JSON.stringify({
      ok: true,
      plan: { goals: [{ id: "g1", title: "Only goal", status: "in_progress", successCriteria: [{ status: "pass" }] }] },
    })
    const { idle, emitted, registered } = setup(() => ({
      status: { raw, active: true, plan: { createdAt: undefined, aggregateComplete: false } },
    }))
    const dispose = await registered

    // when
    await idle("ses_a")

    // then
    expect(emitted).toEqual([
      {
        sessionID: "ses_a",
        active: true,
        progress: { goalsDone: 0, goalsTotal: 1, pass: 1, fail: 0, pending: 0, blocked: 0, activeGoal: "Only goal" },
      },
    ])
    await dispose()
  })

  test("#given the same status twice or no loop #when sessions settle #then only a changed active status continues", async () => {
    // given
    const { idle, synthetic, registered } = setup((sessionID) => (sessionID === "ses_a" ? activeLoop("same") : NO_LOOP))
    const dispose = await registered

    // when
    await idle("ses_a")
    await idle("ses_a")
    await idle("ses_b")

    // then
    expect(synthetic.map((input) => input["sessionID"])).toEqual(["ses_a"])
    await dispose()
  })

  test("#given the continuation cap #when a real user prompt arrives #then the budget restarts, and the host's own continuation never restarts it", async () => {
    // given
    let round = 0
    const { idle, prompt, synthetic, reads, registered } = setup(() => activeLoop(`round-${round++}`))
    const dispose = await registered
    for (let index = 0; index < 10; index++) await idle("ses_a")
    const capped = synthetic.length
    const readsAtCap = reads.length

    // when
    const own = synthetic.at(-1) ?? {}
    await prompt("ses_a", ULW_LOOP_CONTINUATION_PROMPT, own["metadata"] as Record<string, unknown>)
    await idle("ses_a")
    const afterOwn = synthetic.length
    await prompt("ses_a", "keep going")
    await idle("ses_a")

    // then
    expect(capped).toBe(8)
    expect(readsAtCap).toBe(8)
    expect(afterOwn).toBe(8)
    expect(synthetic.length).toBe(9)
    await dispose()
  })

  test("#given an active loop #when the user steers a running turn #then the reminder is appended only mid-run", async () => {
    // given
    const { prompt, event, registered } = setup(() => activeLoop("plan-1"))
    const dispose = await registered

    // when
    const idleText = await prompt("ses_a", "first")
    await event("session.execution.started", "ses_a")
    const runningText = await prompt("ses_a", "steer")
    await event("session.execution.succeeded", "ses_a")
    const settledText = await prompt("ses_a", "after")

    // then
    expect(idleText).toBe("first")
    expect(runningText).toBe(`steer\n\n${ULW_LOOP_STEERING_REMINDER}`)
    expect(settledText).toBe("after")
    await dispose()
  })

  test("#given continuable ulw-execute work for the session #when it settles #then the loop defers to the ulw-execute continuation and reads no status", async () => {
    // given
    const { idle, synthetic, reads, registered } = setup(
      () => activeLoop("plan-1"),
      (sessionID) => sessionID === "ses_a",
    )
    const dispose = await registered

    // when
    await idle("ses_a")
    await idle("ses_b")

    // then
    expect(reads).toEqual(["ses_b"])
    expect(synthetic.map((input) => input["sessionID"])).toEqual(["ses_b"])
    await dispose()
  })

  test("#given a status read that throws #when the session settles #then nothing is injected", async () => {
    // given
    const { idle, synthetic, registered } = setup(() => {
      throw Error("disk gone")
    })
    const dispose = await registered

    // when
    await idle("ses_a")

    // then
    expect(synthetic).toEqual([])
    await dispose()
  })
})
