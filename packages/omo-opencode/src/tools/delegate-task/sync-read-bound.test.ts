import type { PluginInput } from "@opencode-ai/plugin"
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { BackgroundManager } from "../../features/background-agent"
import { createOrGetSession } from "../call-omo-agent/session-creator"
import { createSyncSession } from "./sync-session-creator"
import * as existence from "./sync-session-existence"
import { pollSyncSession } from "./sync-session-poller"
import * as sideEffects from "./sync-session-lifecycle"
import { executeSyncTask } from "./sync-task"
import { __resetTimingConfig, __setTimingConfig } from "./timing"
import type { OpencodeClient, ToolContextWithMetadata } from "./types"

const never = (): Promise<never> => new Promise(() => {})

/** The value, or "no answer" once a hung read has had its chance to settle. */
const answered = <T>(work: Promise<T>): Promise<T | "no answer"> => {
  const gaveUp = Promise.withResolvers<"no answer">()
  const timer = setTimeout(() => gaveUp.resolve("no answer"), 1_000)
  return Promise.race([work, gaveUp.promise]).finally(() => clearTimeout(timer))
}

function context(abort: AbortSignal): ToolContextWithMetadata {
  return { sessionID: "ses_parent", messageID: "msg_parent", agent: "sisyphus", abort }
}

const input = { sessionID: "ses_hung", agentToUse: "oracle", toastManager: null, taskId: undefined }

describe("a session read that never answers", () => {
  afterEach(() => {
    __resetTimingConfig()
  })

  test("#given a hung status and messages read #when the parent aborts #then the poll returns", async () => {
    // given
    __setTimingConfig({ POLL_INTERVAL_MS: 1, ABORT_READ_TIMEOUT_MS: 20 })
    const controller = new AbortController()
    const requested = Promise.withResolvers<undefined>()
    const client = unsafeTestValue<OpencodeClient>({
      session: {
        status: () => {
          requested.resolve(undefined)
          return never()
        },
        messages: never,
        abort: async () => ({}),
      },
    })

    // when
    const poll = pollSyncSession(context(controller.signal), client, input, 60_000)
    await requested.promise
    controller.abort()

    // then
    expect(await answered(poll)).toContain("Task aborted")
  }, 2_000)

  test("#given a hung status and messages read #when the inactivity budget runs out #then the poll times out", async () => {
    // given
    __setTimingConfig({ POLL_INTERVAL_MS: 1 })
    const client = unsafeTestValue<OpencodeClient>({
      session: { status: never, messages: never, abort: async () => ({}) },
    })

    // when
    const result = await answered(pollSyncSession(context(new AbortController().signal), client, input, 60))

    // then
    expect(result).toContain("Poll inactivity timeout")
  }, 2_000)

  test("#given a hung session lookup #when the parent aborts #then the deleted check returns", async () => {
    // given
    const controller = new AbortController()
    const client = unsafeTestValue<OpencodeClient>({ session: { get: never } })

    // when
    const deleted = existence.isSyncSessionDeleted(client, "ses_hung", controller.signal)
    controller.abort()

    // then
    expect(await answered(deleted)).toBe(false)
  }, 2_000)

  test("#given a session teardown that throws #when a sync task ends #then its slot is already released", async () => {
    // given
    __setTimingConfig({ POLL_INTERVAL_MS: 1 })
    const released: string[] = []
    const teardown = spyOn(sideEffects, "cleanupSyncSessionSideEffects").mockImplementation(() => {
      throw new Error("teardown failed")
    })
    const register = spyOn(sideEffects, "registerSyncSessionSideEffects").mockImplementation(async () => {})

    // when
    try {
      const run = executeSyncTask(
        unsafeTestValue({ description: "d", prompt: "p", load_skills: [], run_in_background: false }),
        unsafeTestValue(context(new AbortController().signal)),
        unsafeTestValue({
          client: { session: {} },
          manager: {
            acquireSyncSubagentConcurrency: async () => {},
            releaseSyncSubagentConcurrency: (model: string) => released.push(model),
          },
        }),
        unsafeTestValue({ sessionID: "ses_parent", messageID: "msg_parent" }),
        "oracle",
        unsafeTestValue({ providerID: "test", modelID: "model" }),
        undefined,
        undefined,
        undefined,
        unsafeTestValue({
          createSyncSession: async () => ({ ok: true, sessionID: "ses_child" }),
          sendSyncPrompt: async () => "prompt failed",
          pollSyncSession: async () => null,
          fetchSyncResult: async () => ({ ok: true, textContent: "done" }),
        }),
      )
      await expect(run).rejects.toThrow("teardown failed")
    } finally {
      teardown.mockRestore()
      register.mockRestore()
    }

    // then
    expect(released).toHaveLength(1)
  }, 2_000)

  test("#given a hung lineage read under a blocking task #when the parent aborts #then it returns, frees its slot and creates nothing", async () => {
    // given
    const requested = Promise.withResolvers<undefined>()
    const create = mock(async () => ({ data: { id: "ses_child" } }))
    const client = {
      session: {
        get: () => {
          requested.resolve(undefined)
          return never()
        },
        create,
        abort: async () => ({}),
      },
    }
    const manager = new BackgroundManager({
      pluginContext: unsafeTestValue<PluginInput>({ client, directory: "/tmp" }),
    })
    const release = spyOn(manager, "releaseSyncSubagentConcurrency")
    const controller = new AbortController()

    // when
    const task = executeSyncTask(
      { prompt: "p", description: "d", category: "test", load_skills: [], run_in_background: false },
      context(controller.signal),
      unsafeTestValue({ manager, client, directory: "/tmp" }),
      { sessionID: "ses_parent", messageID: "msg_parent" },
      "test-agent",
      undefined,
      undefined,
    )
    await requested.promise
    controller.abort()

    // then
    expect(await answered(task)).toContain("Task aborted")
    expect(release).toHaveBeenCalledTimes(1)
    expect(create).not.toHaveBeenCalled()
    manager.shutdown()
  }, 2_000)

  test("#given a hung parent read #when the parent aborts #then neither creator makes a session", async () => {
    // given
    const create = mock(async () => ({ data: { id: "ses_child" } }))
    const client = unsafeTestValue<OpencodeClient>({ session: { get: never, create } })
    const controller = new AbortController()

    // when
    const delegated = createSyncSession(client, {
      parentSessionID: "ses_parent",
      agentToUse: "oracle",
      description: "d",
      defaultDirectory: "/tmp",
      abort: controller.signal,
    })
    const called = createOrGetSession(
      { subagent_type: "explore", description: "d", prompt: "p", run_in_background: false },
      context(controller.signal),
      unsafeTestValue<PluginInput>({ client, directory: "/tmp" }),
    ).catch((error: Error) => error.message)
    controller.abort()

    // then
    expect(await answered(delegated)).toEqual({ ok: false, error: "Task aborted." })
    expect(await answered(called)).toBe("Task aborted.")
    expect(create).not.toHaveBeenCalled()
  }, 2_000)
})
