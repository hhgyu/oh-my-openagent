import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"

import type { AgentSession } from "@code-yeongyu/senpi"

import { assistant } from "../__fixtures__/in-process-fallback-session"
import { InProcessRunner } from "../in-process"
import { createBuiltinChildMachine, type BuiltinChildMachine } from "./__fixtures__/builtin-child"
import type { ChildHandle } from "./child-handle"
import { defaultCreateChildSession } from "./create-child-session"

const WAIT_MS = 10_000
setDefaultTimeout(3 * WAIT_MS)

let machine: BuiltinChildMachine | undefined

afterEach(() => {
  machine?.cleanup()
  machine = undefined
})

function within<T>(promise: Promise<T>, what: string): Promise<T> {
  const expired = Promise.withResolvers<never>()
  const timer = setTimeout(() => expired.reject(new Error(`no ${what} within ${WAIT_MS} ms`)), WAIT_MS)
  return Promise.race([promise, expired.promise]).finally(() => clearTimeout(timer))
}

/**
 * A child that is sent `text` during its prompted run. The engine runs its input handlers before it queues a message;
 * here this one waits for `release`, which the test calls once the run it was sent to has settled.
 */
async function childSentDuringRun(mode: "steer" | "followUp", text: string) {
  const settled = Promise.withResolvers<undefined>()
  const released = Promise.withResolvers<undefined>()
  const answered = Promise.withResolvers<undefined>()
  const started = Promise.withResolvers<ChildHandle>()
  const sent = Promise.withResolvers<{ readonly accepted: Promise<void> }>()
  let requests = 0
  const held = await createBuiltinChildMachine((messages) => {
    requests += 1
    const read = JSON.stringify(messages).includes(text)
    if (read) answered.resolve(undefined)
    return assistant("child-succeeds", "stop", read ? "answered the message" : "first answer")
  })
  machine = held
  const runner = new InProcessRunner({
    createSession: async (options) => {
      const session = (await defaultCreateChildSession(options)) as AgentSession
      const emitInput = session.extensionRunner.emitInput.bind(session.extensionRunner)
      session.extensionRunner.emitInput = async (...input) => {
        if (input[0] === text) await released.promise
        return emitInput(...input)
      }
      let runs = 0
      session.subscribe((event) => {
        if (event.type === "agent_settled" && runs === 1) settled.resolve(undefined)
        if (event.type !== "agent_start") return
        runs += 1
        if (runs === 1) void started.promise.then((child) => sent.resolve({ accepted: child[mode](text) }))
      })
      return session
    },
  })
  const child = await runner.start(held.spec("late-input", "succeeds"))
  started.resolve(child)
  const { accepted } = await within(sent.promise, "message sent during the run")
  await within(settled.promise, "settled run")
  return {
    child,
    accepted,
    answered: answered.promise,
    release: () => released.resolve(undefined),
    requests: () => requests,
  }
}

describe("input that reaches the engine's queue after the run it was sent to", () => {
  test.each([
    ["steer", "one more thing"],
    ["followUp", "one more thing"],
    ["steer", "/etc/hosts is the file I meant"],
    ["steer", "/goal pause"],
  ] as const)(
    "#given a %s of %j sent while the child runs #when the engine queues it only after that run settled #then the child answers it and that is the outcome",
    async (mode, text) => {
      // given
      const late = await childSentDuringRun(mode, text)
      // when
      late.release()
      // then
      await within(late.accepted, "accepted message")
      await within(late.answered, "answer to the message")
      expect(await within(late.child.waitForIdle(), "outcome")).toMatchObject({ finalResponse: "answered the message" })
      expect(late.requests()).toBe(2)
      await late.child.dispose()
    },
  )

  test("#given a message held by an input handler that hangs #when the child is aborted #then the abort ends the child without waiting for the handler", async () => {
    // given
    const late = await childSentDuringRun("steer", "one more thing")
    late.accepted.catch(() => undefined)
    // when
    await within(late.child.abort(), "abort")
    // then
    expect(await within(late.child.waitForIdle(), "outcome while the handler hangs")).toMatchObject({
      status: "cancelled",
    })
    late.release()
    await late.child.dispose()
    expect(late.requests()).toBe(1)
  })
})

describe("input queued while the engine compacts", () => {
  test.each([
    ["once the engine has queued it", "queued"],
    ["while an input handler still holds it", "held"],
    ["before the engine was given it", "unsent"],
  ] as const)(
    "#given a message sent during a compaction #when the child is aborted %s #then the next turn never reads it",
    async (_when, stage) => {
      // given
      const queuedOwn = Promise.withResolvers<undefined>()
      const entered = Promise.withResolvers<undefined>()
      const released = Promise.withResolvers<undefined>()
      const withdrawn = Promise.withResolvers<undefined>()
      const compaction = Promise.withResolvers<undefined>()
      let compacting = false
      const transcripts: string[] = []
      const held = await createBuiltinChildMachine((messages) => {
        transcripts.push(JSON.stringify(messages))
        return assistant("child-succeeds", "stop", `answer ${transcripts.length}`)
      })
      machine = held
      let opened: AgentSession | undefined
      const runner = new InProcessRunner({
        createSession: async (options) => {
          const session = (await defaultCreateChildSession(options)) as AgentSession
          Object.defineProperty(session, "isCompacting", { configurable: true, get: () => compacting })
          const settle = session.waitForSettledSessionWork.bind(session)
          session.waitForSettledSessionWork = () => (compacting ? compaction.promise : settle())
          const emitInput = session.extensionRunner.emitInput.bind(session.extensionRunner)
          session.extensionRunner.emitInput = async (...input) => {
            if (input[0] === "withdraw me" && stage === "held") {
              entered.resolve(undefined)
              await released.promise
            }
            return emitInput(...input)
          }
          const change = session.changeQueuedInput.bind(session)
          session.changeQueuedInput = async (...input) => {
            const changed = await change(...input)
            withdrawn.resolve(undefined)
            return changed
          }
          const followUp = session.followUp.bind(session)
          session.followUp = async (...input) => {
            const disposition = await followUp(...input)
            if (input[0] === "withdraw me") queuedOwn.resolve(undefined)
            return disposition
          }
          opened = session
          return session
        },
      })
      const child = await runner.start(held.spec("late-input", "succeeds"))
      await within(child.waitForIdle(), "first outcome")
      await opened?.followUp("queued by the person")
      compacting = true
      const sent = child.followUp("withdraw me")
      sent.catch(() => undefined)
      if (stage === "queued") await within(queuedOwn.promise, "message in the engine's queue")
      if (stage === "held") await within(entered.promise, "message in the input handler")

      // when
      await within(child.abort(), "abort")

      // then
      expect(await within(child.waitForIdle(), "outcome while compacting")).toMatchObject({ status: "cancelled" })
      released.resolve(undefined)
      if (stage !== "unsent") await within(withdrawn.promise, "withdrawn message")
      expect(opened?.getQueuedInputs().map((input) => input.text)).toEqual(["queued by the person"])

      // when
      compacting = false
      compaction.resolve(undefined)
      await within(child.followUp("the next message"), "next message")
      await within(child.waitForIdle(), "next outcome")

      // then
      expect(transcripts.join("\n")).not.toContain("withdraw me")
      await child.dispose()
    },
  )
})
