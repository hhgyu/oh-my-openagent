import { describe, expect, test } from "bun:test"

import { createChildHandle, type ChildSession, type ChildSessionListener } from "./child-handle"

type Prompt = {
  readonly text: string
  readonly behavior: string | undefined
  readonly expands: boolean | undefined
  readonly report: (disposition: "started" | "queued" | "handled") => void
  readonly finish: (reply?: string) => void
}

function fakeSession(streaming: () => boolean = () => false) {
  const prompts: Prompt[] = []
  const queued: string[] = []
  const listeners = new Set<ChildSessionListener>()
  const emit: ChildSessionListener = (event) => {
    for (const listener of [...listeners]) listener(event)
  }
  let last: string | undefined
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
        finish: (reply) => {
          if (reply !== undefined) {
            last = reply
            emit({ type: "agent_start" })
            emit({
              type: "message_end",
              message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" },
            })
            emit({ type: "agent_end" })
          }
          done.resolve(undefined)
        },
      })
      return done.promise.then(() => {})
    },
    async steer(text) {
      queued.push(text)
      return "handled"
    },
    async followUp(text) {
      queued.push(text)
      return "handled"
    },
    async abort() {},
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getLastAssistantText: () => last,
    dispose() {},
  }
  return { session, prompts, queued }
}

async function settledChild() {
  const fake = fakeSession()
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
    await handle.steer("/status now")

    // then
    expect(queued).toEqual([])
    expect(prompts[1]).toMatchObject({ text: "/status now", behavior: "steer", expands: false })
    prompts[1]?.report("started")
    prompts[1]?.finish("second")
    expect(await handle.waitForIdle()).toEqual({ status: "completed", finalResponse: "second" })
  })

  test("#given a child whose turn ended #when the input starts no run #then the settled result stays", async () => {
    // given
    const { handle, prompts } = await settledChild()

    // when
    await handle.steer("consumed by an input handler")
    prompts[1]?.report("handled")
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
