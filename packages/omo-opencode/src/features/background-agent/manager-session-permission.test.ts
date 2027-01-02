import { beforeEach, describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"

import type { PluginInput } from "@opencode-ai/plugin"

import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { resetLiveServerRouteForTesting } from "../../shared/live-server-route"

beforeEach(() => {
  releaseAllPromptAsyncReservationsForTesting()
  resetLiveServerRouteForTesting()
})

describe("BackgroundManager session permission", () => {
  test("passes parent directory route when prompting the child session", async () => {
    // given
    const promptCalls: Array<Record<string, unknown>> = []
    const promptStarted = Promise.withResolvers<void>()
    const client = {
      session: {
        get: async () => ({ data: { directory: "/parent" } }),
        create: async () => ({ data: { id: "ses_child" } }),
        promptAsync: async (input: Record<string, unknown>) => {
          promptCalls.push(input)
          promptStarted.resolve()
          return {}
        },
        abort: async () => ({}),
      },
    }
    const manager = new BackgroundManager({
      pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }),
    })

    // when
    await manager.launch({
      description: "Test task",
      prompt: "Do something",
      agent: "explore",
      parentSessionId: "ses_parent",
      parentMessageId: "msg_parent",
    })
    await promptStarted.promise
    await manager.shutdown()

    // then
    expect(promptCalls).toHaveLength(1)
    expect(promptCalls[0]?.query).toEqual({ directory: "/parent" })
  })

  test("passes query directory when loading the parent session", async () => {
    // given
    const getCalls: Array<Record<string, unknown>> = []
    const promptStarted = Promise.withResolvers<void>()
    const client = {
      session: {
        get: async (input: Record<string, unknown>) => {
          getCalls.push(input)
          return { data: { directory: "/parent" } }
        },
        create: async () => ({ data: { id: "ses_child" } }),
        promptAsync: async () => {
          promptStarted.resolve()
          return {}
        },
        abort: async () => ({}),
      },
    }
    const directory = tmpdir()
    const manager = new BackgroundManager({ pluginContext: unsafeTestValue<PluginInput>({ client, directory }) })

    // when
    await manager.launch({
      description: "Test task",
      prompt: "Do something",
      agent: "explore",
      parentSessionId: "ses_parent",
      parentMessageId: "msg_parent",
    })
    await promptStarted.promise
    await manager.shutdown()

    // then
    expect(getCalls).toHaveLength(2)
    expect(getCalls).toEqual([
      {
        path: { id: "ses_parent" },
        query: { directory },
      },
      {
        path: { id: "ses_parent" },
        query: { directory },
      },
    ])
  })

  test("passes explicit session permission rules to child session creation", async () => {
    // given
    const createCalls: Array<Record<string, unknown>> = []
    const promptStarted = Promise.withResolvers<void>()
    const client = {
      session: {
        get: async () => ({ data: { directory: "/parent" } }),
        create: async (input: Record<string, unknown>) => {
          createCalls.push(input)
          return { data: { id: "ses_child" } }
        },
        promptAsync: async () => {
          promptStarted.resolve()
          return {}
        },
        abort: async () => ({}),
      },
    }
    const manager = new BackgroundManager({
      pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }),
    })

    // when
    await manager.launch({
      description: "Test task",
      prompt: "Do something",
      agent: "explore",
      parentSessionId: "ses_parent",
      parentMessageId: "msg_parent",
      sessionPermission: [{ permission: "question", action: "deny", pattern: "*" }],
    })
    await promptStarted.promise
    await manager.shutdown()

    // then
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]?.body).toEqual({
      parentID: "ses_parent",
      title: "Test task (@explore subagent)",
      permission: [{ permission: "question", action: "deny", pattern: "*" }],
    })
  })

  test("prefixes the category in the child session title", async () => {
    // given
    const createCalls: Array<Record<string, unknown>> = []
    const promptStarted = Promise.withResolvers<void>()
    const client = {
      session: {
        get: async () => ({ data: { directory: "/parent" } }),
        create: async (input: Record<string, unknown>) => {
          createCalls.push(input)
          return { data: { id: "ses_child" } }
        },
        promptAsync: async () => {
          promptStarted.resolve()
          return {}
        },
        abort: async () => ({}),
      },
    }
    const manager = new BackgroundManager({
      pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }),
    })
    const timeout = Promise.withResolvers<never>()
    const timeoutID = setTimeout(
      () => timeout.reject(new Error("waited 1s for categorized child session prompt")),
      1_000,
    )

    // when
    try {
      await manager.launch({
        description: "Test task",
        prompt: "Do something",
        agent: "explore",
        parentSessionId: "ses_parent",
        parentMessageId: "msg_parent",
        category: "quick",
      })
      await Promise.race([promptStarted.promise, timeout.promise])

      // then
      expect(createCalls).toHaveLength(1)
      const body = createCalls[0]?.body as Record<string, unknown> | undefined
      expect(body?.title).toBe("[quick] Test task (@explore subagent)")
    } finally {
      clearTimeout(timeoutID)
      await manager.shutdown()
    }
  })
})

describe("BackgroundManager child session directory", () => {
  function createRecordingClient() {
    const createCalls: Array<Record<string, unknown>> = []
    const promptCalls: Array<Record<string, unknown>> = []
    const promptStarted = Promise.withResolvers<void>()
    const client = {
      session: {
        get: async () => ({ data: { directory: "/parent" } }),
        create: async (input: Record<string, unknown>) => {
          createCalls.push(input)
          return { data: { id: "ses_child" } }
        },
        messages: async () => ({ data: [] }),
        promptAsync: async (input: Record<string, unknown>) => {
          promptCalls.push(input)
          promptStarted.resolve()
          return {}
        },
        abort: async () => ({}),
      },
    }
    return { client, createCalls, promptCalls, promptStarted: promptStarted.promise }
  }

  test("uses input.cwd for the child session create and prompt directory", async () => {
    // given
    const { client, createCalls, promptCalls, promptStarted } = createRecordingClient()
    const manager = new BackgroundManager({
      pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }),
    })

    // when
    await manager.launch({
      description: "Test task",
      prompt: "Do something",
      agent: "explore",
      parentSessionId: "ses_parent",
      parentMessageId: "msg_parent",
      cwd: "/parent-fix-1",
    })
    await promptStarted
    await manager.shutdown()

    // then
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]?.query).toEqual({ directory: "/parent-fix-1" })
    expect(promptCalls).toHaveLength(1)
    expect(promptCalls[0]?.query).toEqual({ directory: "/parent-fix-1" })
  })

  test("falls back to the parent directory when cwd is absent", async () => {
    // given
    const { client, createCalls, promptCalls, promptStarted } = createRecordingClient()
    const manager = new BackgroundManager({
      pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }),
    })

    // when
    await manager.launch({
      description: "Test task",
      prompt: "Do something",
      agent: "explore",
      parentSessionId: "ses_parent",
      parentMessageId: "msg_parent",
    })
    await promptStarted
    await manager.shutdown()

    // then
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]?.query).toEqual({ directory: "/parent" })
    expect(promptCalls).toHaveLength(1)
    expect(promptCalls[0]?.query).toEqual({ directory: "/parent" })
  })

  test("persists cwd on the task record", async () => {
    // given
    const { client, promptStarted } = createRecordingClient()
    const manager = new BackgroundManager({
      pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }),
    })

    // when
    const task = await manager.launch({
      description: "Test task",
      prompt: "Do something",
      agent: "explore",
      parentSessionId: "ses_parent",
      parentMessageId: "msg_parent",
      cwd: "/parent-fix-1",
    })
    await promptStarted
    await manager.shutdown()

    // then
    expect(task.cwd).toBe("/parent-fix-1")
  })

  test("resume prompts the continuation in the task cwd", async () => {
    // given
    const { client, promptCalls, promptStarted } = createRecordingClient()
    const manager = new BackgroundManager({
      pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }),
    })
    const tasks = unsafeTestValue<{ tasks: Map<string, BackgroundTask> }>(manager).tasks
    tasks.set("bg_worktree", {
      id: "bg_worktree",
      sessionId: "ses_worktree",
      parentSessionId: "ses_parent",
      parentMessageId: "msg_parent",
      description: "Worktree member",
      prompt: "Do something",
      agent: "explore",
      status: "completed",
      cwd: "/parent-fix-1",
    })

    // when
    await manager.resume({
      sessionId: "ses_worktree",
      prompt: "continue",
      parentSessionId: "ses_parent",
      parentMessageId: "msg_parent_2",
    })
    await promptStarted
    await manager.shutdown()

    // then
    expect(promptCalls).toHaveLength(1)
    expect(promptCalls[0]?.query).toEqual({ directory: "/parent-fix-1" })
  })
})

describe("BackgroundManager child tool denies", () => {
  type Prompt = { body: { agent?: string; tools?: Record<string, boolean> } }

  function childClient(failFirstWith?: string) {
    const prompts: Prompt[] = []
    const waiting: (() => void)[] = []
    return {
      prompts,
      /** Resolves once the given number of prompts has reached the host. */
      prompted(count: number): Promise<void> {
        const reached = Promise.withResolvers<void>()
        const check = () => {
          if (prompts.length >= count) reached.resolve()
        }
        waiting.push(check)
        check()
        return reached.promise
      },
      session: {
        get: async () => ({ data: { directory: "/parent" } }),
        create: async () => ({ data: { id: "ses_child_denies" } }),
        promptAsync: async (input: Prompt) => {
          prompts.push(input)
          for (const check of waiting) check()
          if (failFirstWith !== undefined && prompts.length === 1) throw new Error(failFirstWith)
          return {}
        },
        abort: async () => ({}),
        messages: async () => ({ data: [] }),
        status: async () => ({ data: {} }),
      },
    }
  }

  // The launch a team member gets: the resolved category model carries the category's tools, and nothing else does.
  const launchInput = {
    description: "Team member",
    prompt: "Do something",
    agent: "sisyphus-junior",
    category: "quick",
    parentSessionId: "ses_parent",
    parentMessageId: "msg_parent",
    model: { providerID: "anthropic", modelID: "claude-sonnet-4-6", tools: { webfetch: false, read: true } },
  }

  test("#given a category that denies a tool #when the child is launched and then resumed #then both prompts deny it", async () => {
    // given
    const client = childClient()
    const manager = new BackgroundManager({
      pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }),
    })

    // when
    const task = await manager.launch(launchInput)
    await client.prompted(1)
    const record = manager.getTask(task.id)
    if (!record) throw new Error("task is gone")
    record.status = "completed"
    releaseAllPromptAsyncReservationsForTesting()
    await manager.resume({
      sessionId: "ses_child_denies",
      prompt: "continue",
      parentSessionId: "ses_parent",
      parentMessageId: "msg_parent",
    })
    await client.prompted(2)
    await manager.shutdown()

    // then
    expect(client.prompts.map((prompt) => prompt.body.tools?.webfetch)).toEqual([false, false])
    expect(client.prompts.map((prompt) => prompt.body.tools?.read)).toEqual([undefined, undefined])
  })

  test("#given a launch whose agent is gone #when it is prompted again as the fallback agent #then the deny stays", async () => {
    // given
    const client = childClient("agent.name: Agent not found: sisyphus-junior")
    const manager = new BackgroundManager({
      pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }),
    })

    // when
    await manager.launch(launchInput)
    await client.prompted(2)
    await manager.shutdown()

    // then
    expect(client.prompts[1]?.body.agent).toBe("general")
    expect(client.prompts[1]?.body.tools?.webfetch).toBe(false)
  })
})
