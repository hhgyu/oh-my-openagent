/// <reference types="bun-types" />

import { describe, test, expect, mock } from "bun:test"
import { tmpdir } from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import { BackgroundManager } from "./manager"
import { MIN_SESSION_GONE_POLLS } from "./session-existence"
import type { BackgroundTask } from "./types"

function createPluginContext(client: object): PluginInput {
  const directory = tmpdir()
  return {
    project: {
      id: "test-project",
      worktree: directory,
      time: { created: Date.now() },
    },
    directory,
    worktree: directory,
    serverUrl: new URL("http://localhost:4096"),
    $: {} as PluginInput["$"],
    client: client as PluginInput["client"],
  }
}

function createManagerWithStatus(
  statusImpl: () => Promise<{ data: Record<string, { type: string }> }>,
): BackgroundManager {
  const client = {
    session: {
      status: statusImpl,
      prompt: async () => ({}),
      promptAsync: async () => ({}),
      abort: async () => ({}),
      todo: async () => ({ data: [] }),
      messages: async () => ({ data: [] }),
    },
  }

  return new BackgroundManager({ pluginContext: createPluginContext(client) })
}

describe("BackgroundManager polling overlap", () => {
  test("skips overlapping pollRunningTasks executions", async () => {
    //#given
    let activeCalls = 0
    let maxActiveCalls = 0
    let statusCallCount = 0
    let releaseStatus: (() => void) | undefined
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve
    })

    const manager = createManagerWithStatus(async () => {
      statusCallCount += 1
      activeCalls += 1
      maxActiveCalls = Math.max(maxActiveCalls, activeCalls)
      await statusGate
      activeCalls -= 1
      return { data: {} }
    })

    //#when
    const firstPoll = manager["pollRunningTasks"]()
    await Promise.resolve()
    const secondPoll = manager["pollRunningTasks"]()
    releaseStatus?.()
    await Promise.all([firstPoll, secondPoll])
    manager.shutdown()

    //#then
    expect(maxActiveCalls).toBe(1)
    expect(statusCallCount).toBe(1)
  })
})

function createRunningTask(sessionId: string): BackgroundTask {
  return {
    id: `bg_test_${sessionId}`,
    sessionId,
    parentSessionId: "parent-session",
    parentMessageId: "parent-msg",
    description: "test task",
    prompt: "test",
    agent: "explore",
    status: "running",
    startedAt: new Date(),
    progress: { toolCalls: 0, lastUpdate: new Date() },
  }
}

function injectTask(manager: BackgroundManager, task: BackgroundTask): void {
  manager["tasks"].set(task.id, task)
}

function createManagerWithClient(clientOverrides: Record<string, unknown> = {}): BackgroundManager {
  const client = {
    session: {
      status: async () => ({ data: {} }),
      get: async () => ({ data: { id: "ses-default" } }),
      prompt: async () => ({}),
      promptAsync: async () => ({}),
      abort: async () => ({}),
      todo: async () => ({ data: [] }),
      messages: async () => ({
        data: [
          {
            info: { role: "assistant", finish: "end_turn", id: "msg-2" },
            parts: [{ type: "text", text: "done" }],
          },
          {
            info: { role: "user", id: "msg-1" },
            parts: [{ type: "text", text: "go" }],
          },
        ],
      }),
      ...clientOverrides,
    },
  }
  return new BackgroundManager({
    pluginContext: createPluginContext(client),
    config: undefined,
    enableParentSessionNotifications: false,
  })
}

describe("BackgroundManager verifySessionExists", () => {
  describe("#given session.get reports a not-found response", () => {
    test("#when verifySessionExists runs #then it returns false", async () => {
      //#given
      const manager = createManagerWithClient({
        get: async () => ({
          error: { message: "Session not found", status: 404 },
          data: undefined,
        }),
      })

      //#when
      const result = await manager["verifySessionExists"]("ses-missing")
      await manager.shutdown()

      //#then
      expect(result).toBe(false)
    })
  })

  describe("#given session.get reports a transient transport error", () => {
    test("#when verifySessionExists runs #then it returns true", async () => {
      //#given
      const manager = createManagerWithClient({
        get: async () => ({
          error: { message: "Network timeout", status: 500 },
          data: undefined,
        }),
      })

      //#when
      const result = await manager["verifySessionExists"]("ses-transient")
      await manager.shutdown()

      //#then
      expect(result).toBe(true)
    })
  })
})

describe("BackgroundManager pollRunningTasks", () => {
  describe("#given a running task whose session is no longer in status response", () => {
    test("#when pollRunningTasks runs #then completes the task instead of leaving it running", async () => {
      //#given
      const manager = createManagerWithClient()
      const task = createRunningTask("ses-gone")
      injectTask(manager, task)

      //#when
      const poll = manager["pollRunningTasks"]
      await poll.call(manager)
      manager.shutdown()

      //#then
      expect(task.status).toBe("completed")
      expect(task.completedAt).toBeDefined()
    })

    test("#when the first missing-status poll has no output #then it does not fail the task yet", async () => {
      //#given
      const getSession = mock(async () => ({
        error: { message: "Session not found", status: 404 },
        data: undefined,
      }))
      const manager = createManagerWithClient({
        get: getSession,
        messages: async () => ({ data: [] }),
      })
      const task = createRunningTask("ses-first-miss")
      injectTask(manager, task)

      //#when
      const poll = manager["pollRunningTasks"]
      await poll.call(manager)
      await manager.shutdown()

      //#then
      expect(task.status).toBe("running")
      expect(task.error).toBeUndefined()
      expect(task.consecutiveMissedPolls).toBe(1)
      expect(getSession).not.toHaveBeenCalled()
    })

    test("#when status polling is unavailable #then it does not complete or increment missed polls", async () => {
      const cases: Array<{
        name: string
        status?: (() => Promise<{ data: Record<string, { type: string }> }>) | undefined
      }> = [
        { name: "missing status method", status: undefined },
        {
          name: "throwing status method",
          status: async () => {
            throw new Error("status unavailable")
          },
        },
      ]

      for (const testCase of cases) {
        //#given
        let abortCallCount = 0
        const manager = createManagerWithClient({
          status: testCase.status,
          abort: async () => {
            abortCallCount += 1
            return {}
          },
        })
        const task = createRunningTask(`ses-${testCase.name.replace(/ /g, "-")}`)
        injectTask(manager, task)

        //#when
        const poll = manager["pollRunningTasks"]
        for (let count = 0; count < MIN_SESSION_GONE_POLLS + 1; count += 1) {
          await poll.call(manager)
        }

        //#then
        expect(task.status).toBe("running")
        expect(task.completedAt).toBeUndefined()
        expect(task.error).toBeUndefined()
        expect(task.consecutiveMissedPolls ?? 0).toBe(0)
        expect(abortCallCount).toBe(0)

        await manager.shutdown()
      }
    })

    test("#when reliable status polling omits the session #then it completes through the session-gone path", async () => {
      //#given
      const manager = createManagerWithClient({
        status: async () => ({ data: {} }),
      })
      const task = createRunningTask("ses-reliably-gone")
      injectTask(manager, task)

      //#when
      const poll = manager["pollRunningTasks"]
      for (let count = 0; count < MIN_SESSION_GONE_POLLS; count += 1) {
        await poll.call(manager)
      }
      await manager.shutdown()

      //#then
      expect(task.status).toBe("completed")
      expect(task.completedAt).toBeDefined()
    })
  })

  describe("#given a running task whose session status is idle", () => {
    test("#when pollRunningTasks runs #then completes the task", async () => {
      //#given
      const manager = createManagerWithClient({
        status: async () => ({ data: { "ses-idle": { type: "idle" } } }),
      })
      const task = createRunningTask("ses-idle")
      injectTask(manager, task)

      //#when
      const poll = manager["pollRunningTasks"]
      await poll.call(manager)
      manager.shutdown()

      //#then
      expect(task.status).toBe("completed")
    })

    test("#when output was already observed from events #then it completes without fetching messages", async () => {
      //#given
      let messagesCallCount = 0
      const manager = createManagerWithClient({
        status: async () => ({ data: { "ses-idle-cached": { type: "idle" } } }),
        messages: async () => {
          messagesCallCount += 1
          return {
            data: [
              {
                info: { role: "assistant", finish: "end_turn", id: "msg-2" },
                parts: [{ type: "text", text: "done" }],
              },
            ],
          }
        },
      })
      const task = createRunningTask("ses-idle-cached")
      injectTask(manager, task)

      manager.handleEvent({
        type: "message.part.updated",
        properties: { sessionID: "ses-idle-cached", type: "text" },
      })

      //#when
      const poll = manager["pollRunningTasks"]
      await poll.call(manager)
      manager.shutdown()

      //#then
      expect(task.status).toBe("completed")
      expect(messagesCallCount).toBe(0)
    })

    test("#when todo state was already observed from events #then it completes without fetching todos", async () => {
      //#given
      let todoCallCount = 0
      const manager = createManagerWithClient({
        status: async () => ({ data: { "ses-idle-todo-cached": { type: "idle" } } }),
        todo: async () => {
          todoCallCount += 1
          return { data: [] }
        },
      })
      const task = createRunningTask("ses-idle-todo-cached")
      injectTask(manager, task)

      manager.handleEvent({
        type: "message.part.updated",
        properties: { sessionID: "ses-idle-todo-cached", type: "text" },
      })
      manager.handleEvent({
        type: "todo.updated",
        properties: {
          sessionID: "ses-idle-todo-cached",
          todos: [{ id: "todo-1", content: "done", status: "completed", priority: "high" }],
        },
      })

      //#when
      const poll = manager["pollRunningTasks"]
      await poll.call(manager)
      manager.shutdown()

      //#then
      expect(task.status).toBe("completed")
      expect(todoCallCount).toBe(0)
    })

    test("#when cached incomplete todos become complete before idle polling #then refreshes todos and completes", async () => {
      //#given
      let todoCallCount = 0
      const manager = createManagerWithClient({
        status: async () => ({ data: { "ses-idle-stale-todos": { type: "idle" } } }),
        todo: async () => {
          todoCallCount += 1
          return {
            data: [{ content: "compile result", status: "completed", priority: "high" }],
          }
        },
      })
      const task = createRunningTask("ses-idle-stale-todos")
      injectTask(manager, task)

      manager.handleEvent({
        type: "message.part.updated",
        properties: { sessionID: "ses-idle-stale-todos", type: "text" },
      })
      manager.handleEvent({
        type: "todo.updated",
        properties: {
          sessionID: "ses-idle-stale-todos",
          todos: [{ content: "compile result", status: "in_progress", priority: "high" }],
        },
      })

      //#when
      const poll = manager["pollRunningTasks"]
      await poll.call(manager)
      manager.shutdown()

      //#then
      expect(task.status).toBe("completed")
      expect(todoCallCount).toBe(1)
    })
  })

  describe("#given a running task whose session status is busy", () => {
    test("#when pollRunningTasks runs #then keeps the task running", async () => {
      //#given
      const manager = createManagerWithClient({
        status: async () => ({ data: { "ses-busy": { type: "busy" } } }),
      })
      const task = createRunningTask("ses-busy")
      injectTask(manager, task)

      //#when
      const poll = manager["pollRunningTasks"]
      await poll.call(manager)
      manager.shutdown()

      //#then
      expect(task.status).toBe("running")
    })

    test("#when progress is older than prune TTL #then active status still keeps the task running", async () => {
      //#given
      const manager = createManagerWithClient({
        status: async () => ({ data: { "ses-busy-stale": { type: "busy" } } }),
      })
      const task = createRunningTask("ses-busy-stale")
      task.startedAt = new Date(Date.now() - 60 * 60 * 1000)
      task.progress = {
        toolCalls: 4,
        lastUpdate: new Date(Date.now() - 35 * 60 * 1000),
      }
      injectTask(manager, task)

      //#when
      const poll = manager["pollRunningTasks"]
      await poll.call(manager)
      manager.shutdown()

      //#then
      expect(task.status).toBe("running")
      expect(task.error).toBeUndefined()
    })
  })

  describe("#given a running task whose session has terminal non-idle status", () => {
    test('#when session status is "interrupted" #then completes the task', async () => {
      //#given
      const manager = createManagerWithClient({
        status: async () => ({ data: { "ses-interrupted": { type: "interrupted" } } }),
      })
      const task = createRunningTask("ses-interrupted")
      injectTask(manager, task)

      //#when
      const poll = manager["pollRunningTasks"]
      await poll.call(manager)
      manager.shutdown()

      //#then
      expect(task.status).toBe("completed")
      expect(task.completedAt).toBeDefined()
    })

    test("#when session status is an unknown type #then completes the task", async () => {
      //#given
      const manager = createManagerWithClient({
        status: async () => ({ data: { "ses-unknown": { type: "some-weird-status" } } }),
      })
      const task = createRunningTask("ses-unknown")
      injectTask(manager, task)

      //#when
      const poll = manager["pollRunningTasks"]
      await poll.call(manager)
      manager.shutdown()

      //#then
      expect(task.status).toBe("completed")
      expect(task.completedAt).toBeDefined()
    })
  })
})

describe("BackgroundManager polling a resumed task", () => {
  type HistoryMessage = {
    info: { id: string; role: string; parentID?: string; finish?: string; time: { created: number } }
    parts: Array<{ type: string; text: string; metadata?: Record<string, unknown> }>
  }

  // The host writes the prompt an assistant message answers into its parentID.
  function message(id: string, role: string, created: number, parentID = "msg_3"): HistoryMessage {
    return {
      info: { id, role, ...(role === "assistant" ? { parentID, finish: "end_turn" } : {}), time: { created } },
      parts: [{ type: "text", text: id }],
    }
  }

  async function resumeCompletedTask(sessionID: string) {
    const host = {
      history: [message("msg_1", "user", Date.now()), message("msg_2", "assistant", Date.now(), "msg_1")],
      failingReads: 0,
    }
    let admitted = () => {}
    const promptAdmitted = new Promise<void>((resolve) => {
      admitted = resolve
    })
    const manager = createManagerWithClient({
      messages: async () => {
        if (host.failingReads > 0) {
          host.failingReads -= 1
          throw new Error("history unavailable")
        }
        return { data: [...host.history] }
      },
      promptAsync: async (input: { body: { parts: HistoryMessage["parts"] } }) => {
        host.history.push({ ...message("msg_3", "user", Date.now()), parts: input.body.parts })
        admitted()
        return {}
      },
    })
    const task: BackgroundTask = { ...createRunningTask(sessionID), status: "completed" }
    injectTask(manager, task)
    manager["observedOutputSessions"].add(sessionID)
    await manager.resume({
      sessionId: sessionID,
      prompt: "continue",
      parentSessionId: "parent-session",
      parentMessageId: "parent-msg-2",
    })
    return { host, manager, task, promptAdmitted }
  }

  async function pollOnce(manager: BackgroundManager, task: BackgroundTask): Promise<string> {
    await manager["pollRunningTasks"]()
    return task.status
  }

  test("#given the earlier answer carries the resume timestamp #when polled before the new turn #then the task keeps running", async () => {
    //#given
    const { host, manager, task, promptAdmitted } = await resumeCompletedTask("ses_resume_same_ms")
    const startedAt = task.startedAt?.getTime() ?? 0
    for (const old of host.history.slice(0, 2)) old.info.time.created = startedAt
    await promptAdmitted

    //#when
    const status = await pollOnce(manager, task)
    await manager.shutdown()

    //#then
    expect(status).toBe("running")
  })

  test("#given the host stamps the new answer before the plugin clock #when polled #then the task completes", async () => {
    //#given
    const { host, manager, task, promptAdmitted } = await resumeCompletedTask("ses_resume_skew")
    await promptAdmitted
    for (const old of host.history.slice(0, 2)) old.info.time.created = (task.startedAt?.getTime() ?? 0) - 60_000
    host.history.push(message("msg_4", "assistant", (task.startedAt?.getTime() ?? 0) - 1000))

    //#when
    const status = await pollOnce(manager, task)
    await manager.shutdown()

    //#then
    expect(status).toBe("completed")
  })

  test("#given the new turn finished before the first poll #when polled #then the task completes at once", async () => {
    //#given
    const { host, manager, task, promptAdmitted } = await resumeCompletedTask("ses_resume_fast")
    await promptAdmitted
    host.history.push(message("msg_4", "assistant", task.startedAt?.getTime() ?? 0))

    //#when
    const status = await pollOnce(manager, task)
    await manager.shutdown()

    //#then
    expect(status).toBe("completed")
  })

  test("#given a failed history read #when polled again after it recovers #then only the successful read completes the task", async () => {
    //#given
    const { host, manager, task, promptAdmitted } = await resumeCompletedTask("ses_resume_read_failure")
    await promptAdmitted
    host.history.push(message("msg_4", "assistant", Date.now()))
    host.failingReads = 1

    //#when
    const afterFailedRead = await pollOnce(manager, task)
    const afterRecovery = await pollOnce(manager, task)
    await manager.shutdown()

    //#then
    expect(afterFailedRead).toBe("running")
    expect(afterRecovery).toBe("completed")
  })

  test("#given another prompt is recorded and answered first #when polled #then the task keeps running", async () => {
    //#given
    const { host, manager, task, promptAdmitted } = await resumeCompletedTask("ses_resume_other_prompt")
    await promptAdmitted
    host.history.splice(
      2,
      0,
      message("msg_other", "user", Date.now()),
      message("msg_other_answer", "assistant", Date.now(), "msg_other"),
    )

    //#when
    const status = await pollOnce(manager, task)
    await manager.shutdown()

    //#then
    expect(status).toBe("running")
  })

  test("#given the earlier turn writes another message after the prompt #when polled #then the task keeps running", async () => {
    //#given
    const { host, manager, task, promptAdmitted } = await resumeCompletedTask("ses_resume_late_old_turn")
    await promptAdmitted
    host.history.push(message("msg_4", "assistant", Date.now(), "msg_1"))

    //#when
    const status = await pollOnce(manager, task)
    await manager.shutdown()

    //#then
    expect(status).toBe("running")
  })

  test("#given a later turn of the same run answered #when polled #then the task completes", async () => {
    //#given
    const { host, manager, task, promptAdmitted } = await resumeCompletedTask("ses_resume_continuation")
    await promptAdmitted
    host.history.push(message("msg_4", "user", Date.now()), message("msg_5", "assistant", Date.now(), "msg_4"))

    //#when
    const status = await pollOnce(manager, task)
    await manager.shutdown()

    //#then
    expect(status).toBe("completed")
  })

  test("#given a fallback moved the resumed task to a new session #when polled #then its output completes the task", async () => {
    //#given
    const { manager, task, promptAdmitted, host } = await resumeCompletedTask("ses_resume_before_fallback")
    await promptAdmitted
    task.sessionId = "ses_resume_fallback"
    host.history.splice(
      0,
      host.history.length,
      message("msg_6", "user", Date.now()),
      message("msg_7", "assistant", Date.now()),
    )

    //#when
    const status = await pollOnce(manager, task)
    await manager.shutdown()

    //#then
    expect(status).toBe("completed")
  })

  test.each([{ read: "status" }, { read: "messages" }, { read: "todo" }])(
    "#given the task starts a new run during the $read read #when polled #then the new run keeps running",
    async ({ read }) => {
      //#given
      const task = createRunningTask(`ses_rerun_${read}`)
      const startNewRun = (during: string) => {
        if (during === read) task.startedAt = new Date()
      }
      const manager = createManagerWithClient({
        status: async () => {
          startNewRun("status")
          return { data: {} }
        },
        messages: async () => {
          startNewRun("messages")
          return { data: [message("msg_1", "user", Date.now()), message("msg_2", "assistant", Date.now(), "msg_1")] }
        },
        todo: async () => {
          startNewRun("todo")
          return { data: [] }
        },
      })
      injectTask(manager, task)

      //#when
      const status = await pollOnce(manager, task)
      await manager.shutdown()

      //#then
      expect(status).toBe("running")
    },
  )
})
