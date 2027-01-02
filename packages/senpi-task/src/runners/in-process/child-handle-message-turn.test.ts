import { describe, expect, test } from "bun:test"

import { createChildHandle, type ChildSession, type ChildSessionListener } from "./child-handle"

type Prompt = {
  readonly text: string
  readonly behavior: string | undefined
  readonly expands: boolean | undefined
  readonly report: (disposition: "started" | "queued" | "handled") => void
  readonly finish: (reply?: string) => void
  readonly refuse: (error: Error) => void
}

function fakeSession(
  streaming: () => boolean = () => false,
  queueHeld?: Promise<undefined>,
  compacting: () => boolean = () => false,
) {
  const prompts: Prompt[] = []
  const queued: string[] = []
  const listeners = new Set<ChildSessionListener>()
  const emit: ChildSessionListener = (event) => {
    for (const listener of [...listeners]) listener(event)
  }
  let last: string | undefined
  const work = Promise.withResolvers<undefined>()
  const run = (reply: string): void => {
    last = reply
    emit({ type: "agent_start" })
    emit({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" },
    })
    emit({ type: "agent_end" })
  }
  /** Ends the work the engine owns, after the run it made out of its queue, if it made one. */
  const settleEngine = (reply?: string): void => {
    if (reply !== undefined) run(reply)
    work.resolve(undefined)
  }
  const session: ChildSession = {
    sessionId: "child-session-1",
    get isStreaming() {
      return streaming()
    },
    prompt(text, options) {
      const done = Promise.withResolvers<undefined>()
      prompts.push({
        text,
        behavior: options?.streamingBehavior,
        expands: options?.expandPromptTemplates,
        report: (disposition) => options?.promptDisposition?.(disposition),
        refuse: (error) => done.reject(error),
        finish: (reply) => {
          if (reply !== undefined) run(reply)
          done.resolve(undefined)
        },
      })
      return done.promise.then(() => {})
    },
    async steer(text) {
      queued.push(text)
      await queueHeld
      return "handled"
    },
    async followUp(text) {
      queued.push(text)
      return "handled"
    },
    async abort() {},
    get isCompacting() {
      return compacting()
    },
    waitForSettledSessionWork: () => (compacting() ? work.promise : Promise.resolve()),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getLastAssistantText: () => last,
    dispose() {},
  }
  return { session, prompts, queued, settleEngine }
}

async function settledChild(compacting?: () => boolean) {
  const fake = fakeSession(undefined, undefined, compacting)
  const handle = createChildHandle({ taskId: "st_1", session: fake.session, promptText: "work" })
  fake.prompts[0]?.finish("first")
  await handle.waitForIdle()
  return { ...fake, handle }
}

describe("in-process message to a child running no turn", () => {
  test("#given a child whose turn ended #when steered #then a turn starts on the text as written", async () => {
    // given
    const { handle, prompts, queued } = await settledChild()

    // when
    const sent = handle.steer("/status now")

    // then
    expect(queued).toEqual([])
    expect(prompts[1]).toMatchObject({ text: "/status now", behavior: "steer", expands: false })
    prompts[1]?.report("started")
    await sent
    prompts[1]?.finish("second")
    expect(await handle.waitForIdle()).toEqual({ status: "completed", finalResponse: "second" })
  })

  test("#given a child whose turn ended #when the input starts no run #then the settled result stays", async () => {
    // given
    const { handle, prompts } = await settledChild()

    // when
    const sent = handle.steer("consumed by an input handler")
    prompts[1]?.report("handled")
    await sent
    prompts[1]?.finish()

    // then
    expect(await handle.waitForIdle()).toEqual({ status: "completed", finalResponse: "first" })
  })

  test("#given a running turn #when a slash text is sent #then it joins the turn as plain text", async () => {
    // given
    const fake = fakeSession(() => true)
    const handle = createChildHandle({ taskId: "st_1", session: fake.session, promptText: "work" })

    // when
    const sent = handle.followUp("/help")
    fake.prompts[1]?.report("queued")
    fake.prompts[1]?.finish()
    await sent

    // then
    expect(fake.queued).toEqual([])
    expect(fake.prompts[1]).toMatchObject({ text: "/help", behavior: "followUp", expands: false })
  })
})

describe("in-process message refused before a turn started", () => {
  for (const send of ["steer", "followUp"] as const) {
    test(`#given a child whose turn ended #when ${send} is refused #then the sender hears it and the result stays`, async () => {
      // given
      const { handle, prompts } = await settledChild()

      // when
      const sent = handle[send]("one more thing")
      prompts[1]?.refuse(new Error("No API key configured"))

      // then
      await expect(sent).rejects.toThrow("No API key configured")
      expect(await handle.waitForIdle()).toEqual({ status: "completed", finalResponse: "first" })
    })
  }

  test("#given a message that started a turn #when the turn then throws #then the turn ends in that error", async () => {
    // given
    const { handle, prompts } = await settledChild()

    // when
    const sent = handle.steer("one more thing")
    prompts[1]?.report("started")
    await sent
    prompts[1]?.refuse(new Error("provider failed"))

    // then
    expect(await handle.waitForIdle()).toMatchObject({ status: "error", failure: { kind: "child-prompt-failed" } })
  })
})

describe("in-process message held by an input handler that hangs", () => {
  const held = [
    { place: "an idle child", running: false, text: "one more thing" },
    { place: "the queue of a running turn", running: true, text: "one more thing" },
    { place: "a running turn as a slash text", running: true, text: "/one more thing" },
  ]
  const cases = held.flatMap((at) => (["abort", "dispose"] as const).map((end) => ({ ...at, end })))

  test.each(cases)(
    "#given a message held on the way to $place #when the child gets $end #then its sender is told at once it was not read",
    async ({ running, text, end }) => {
      // given
      const fake = fakeSession(() => running, Promise.withResolvers<undefined>().promise)
      const handle = createChildHandle({ taskId: "st_1", session: fake.session, promptText: "work" })
      if (!running) {
        fake.prompts[0]?.finish("first")
        await handle.waitForIdle()
      }
      const refusal = handle.steer(text).then(
        () => "accepted",
        (error: Error) => `${error.name}: ${error.message}`,
      )

      // when
      await handle[end]()

      // then
      expect(await refusal).toBe("AbortError: The task was stopped before it read this message.")
      if (!running) expect(await handle.waitForIdle()).toEqual({ status: "cancelled" })
    },
  )
})

describe("in-process message to a child whose engine is compacting", () => {
  test("#given an idle child #when the engine runs the queued input later #then that run is the next result", async () => {
    // given
    const { handle, prompts, queued, settleEngine } = await settledChild(() => true)

    // when
    await handle.followUp("more")
    const next = handle.waitForIdle()
    settleEngine("second")

    // then
    expect(await next).toEqual({ status: "completed", finalResponse: "second" })
    expect(queued).toEqual(["more"])
    expect(prompts).toHaveLength(1)
  })

  test("#given an idle child #when the engine starts no run for it #then the settled result stays", async () => {
    // given
    const { handle, settleEngine } = await settledChild(() => true)

    // when
    await handle.steer("more")
    const next = handle.waitForIdle()
    settleEngine()

    // then
    expect(await next).toEqual({ status: "completed", finalResponse: "first" })
  })

  test("#given a running turn #when it ends before the queued run #then the turn waits for that run", async () => {
    // given
    let compacting = false
    const fake = fakeSession(
      () => true,
      undefined,
      () => compacting,
    )
    const handle = createChildHandle({ taskId: "st_1", session: fake.session, promptText: "work" })
    compacting = true

    // when
    await handle.followUp("more")
    const turn = handle.waitForIdle()
    fake.prompts[0]?.finish("first")
    // Every microtask of the ended prompt has run by the next turn of the event loop.
    await new Promise((resolve) => setImmediate(resolve))
    fake.settleEngine("second")

    // then
    expect(await turn).toEqual({ status: "completed", finalResponse: "second" })
  })

  test.each(["an idle child", "a running turn"] as const)(
    "#given a message queued for the compaction of %s #when the turn is aborted #then it ends before the compaction",
    async (place) => {
      // given
      let compacting = false
      const fake = fakeSession(
        () => place === "a running turn",
        undefined,
        () => compacting,
      )
      const handle = createChildHandle({ taskId: "st_1", session: fake.session, promptText: "work" })
      if (place === "an idle child") {
        fake.prompts[0]?.finish("first")
        await handle.waitForIdle()
      }
      compacting = true
      await handle.followUp("more")
      let outcome: unknown = "pending"
      void handle.waitForIdle().then((settled) => {
        outcome = settled
      })
      fake.prompts[0]?.finish("first")
      // The ended prompt has run every microtask by the next turn of the event loop: the turn now waits on the engine.
      await new Promise((resolve) => setImmediate(resolve))

      // when
      await handle.abort()
      await new Promise((resolve) => setImmediate(resolve))

      // then
      expect(outcome).toEqual({ status: "cancelled" })
    },
  )
})
