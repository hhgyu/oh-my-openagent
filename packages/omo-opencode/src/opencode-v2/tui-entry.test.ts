import { describe, expect, it } from "bun:test"

import { NATIVE_EDITION_GUIDE_URL, NATIVE_EDITION_INSTALL_COMMAND } from "../cli/native-edition-hint"
import tuiModule from "../tui"
import { COMPUTER_COMMAND_OUTPUT_EVENT_TYPE, COMPUTER_PERMISSION_EVENT_TYPE } from "../v2/computer/command-output-event"
import { GOAL_COMMAND_OUTPUT_EVENT_TYPE } from "../v2/goal/command-output-event"
import { MEMORY_COMMAND_OUTPUT_EVENT_TYPE } from "../v2/memory/command-output-event"
import { ULW_LOOP_NOTICE_EVENT_TYPE } from "../v2/rpc/ulw-loop"
import {
  showComputerEvents,
  showMemoryCommandOutput,
  showOpenCodeV2Notice,
  showUlwLoopNotices,
  type MemoryOutputTui,
} from "./tui-entry"

type ShownToast = { readonly title: string; readonly message: string; readonly variant: string }

function recordingContext(): {
  readonly shown: ShownToast[]
  readonly context: Parameters<typeof showOpenCodeV2Notice>[0]
} {
  const shown: ShownToast[] = []
  return { shown, context: { ui: { toast: { show: (options) => shown.push(options) } } } }
}

describe("OpenCode 2 TUI notice", () => {
  it("shows one warning toast that points to OmO Native", () => {
    // given
    const { shown, context } = recordingContext()

    // when
    showOpenCodeV2Notice(context)

    // then
    expect(shown).toHaveLength(1)
    expect(shown[0]?.variant).toBe("warning")
    expect(shown[0]?.message).toContain(NATIVE_EDITION_INSTALL_COMMAND)
    expect(shown[0]?.message).toContain(NATIVE_EDITION_GUIDE_URL)
    expect(shown[0]?.message).toContain("native OmO agents, Native LSP tools")
    expect(shown[0]?.message).toContain("Remaining Native tools, hooks and orchestration")
    expect(shown[0]?.message).not.toContain("agents, tools and hooks are not active")
  })

  it("keeps the V1 tui entry and adds a V2 setup that shows the notice on every start", async () => {
    // given
    const definition: Record<string, unknown> = tuiModule
    const { shown, context } = recordingContext()
    const setup = definition["setup"]

    // when
    if (typeof setup !== "function") throw new Error("setup missing")
    await setup(context)
    await setup(context)

    // then
    expect(definition["id"]).toBe("oh-my-openagent:tui")
    expect(typeof definition["tui"]).toBe("function")
    expect(shown).toHaveLength(2)
  })
})

describe("OpenCode 2 TUI memory command output", () => {
  type Handler = (event: { readonly data: unknown }) => void
  function outputContext() {
    const handlers = new Map<string, Handler>()
    const dialogs: { title: string; message: string }[] = []
    const toasts: { title: string; message: string; variant: string; sessionID: string }[] = []
    const context: MemoryOutputTui = {
      data: {
        on: (type, handler) => {
          handlers.set(type, handler)
          return () => {
            handlers.delete(type)
          }
        },
      },
      ui: {
        dialog: {
          alert: async (options) => {
            dialogs.push(options)
          },
        },
        toast: {
          show: (options) => {
            toasts.push(options)
          },
        },
      },
    }
    return { handlers, dialogs, toasts, context }
  }

  it("#given a subscribed TUI #when the server emits a result and a failure #then memory and goal results open a dialog and the failure an error toast", async () => {
    // given
    const t = outputContext()
    showMemoryCommandOutput(t.context)
    const emit = t.handlers.get(MEMORY_COMMAND_OUTPUT_EVENT_TYPE)
    const emitGoal = t.handlers.get(GOAL_COMMAND_OUTPUT_EVENT_TYPE)
    if (emit === undefined || emitGoal === undefined) throw new Error("not subscribed")
    // when
    emit({ data: { sessionID: "ses_1", command: "omo:memory", level: "info", text: "# Memory: me" } })
    emit({ data: { sessionID: "ses_1", command: "omo:search", level: "error", text: "/omo:search failed: boom" } })
    emit({ data: { unrelated: true } })
    emitGoal({ data: { sessionID: "ses_1", command: "omo:goal", level: "info", text: "Goal active" } })
    await Promise.resolve()
    // then
    expect(t.dialogs).toEqual([
      { title: "/omo:memory", message: "# Memory: me" },
      { title: "/omo:goal", message: "Goal active" },
    ])
    expect(t.toasts).toEqual([
      { title: "/omo:search", message: "/omo:search failed: boom", variant: "error", sessionID: "ses_1" },
    ])
  })

  it("#given a subscribed TUI #when computer use emits /computer output and a missing OS permission #then the output opens a dialog and the permission a warning toast", async () => {
    // given
    const t = outputContext()
    const unsubscribe = showComputerEvents(t.context)
    const output = t.handlers.get(COMPUTER_COMMAND_OUTPUT_EVENT_TYPE)
    const permission = t.handlers.get(COMPUTER_PERMISSION_EVENT_TYPE)
    if (output === undefined || permission === undefined) throw new Error("not subscribed")
    // when
    output({ data: { sessionID: "ses_1", command: "omo:computer", level: "info", text: "Computer use: enabled=true" } })
    permission({ data: { sessionID: "ses_1", permission: "accessibility", app: "Terminal" } })
    permission({ data: { sessionID: "ses_1", permission: "camera", app: "Terminal" } })
    await Promise.resolve()
    unsubscribe()
    // then
    expect(t.dialogs).toEqual([{ title: "/omo:computer", message: "Computer use: enabled=true" }])
    expect(t.toasts.map((toast) => [toast.variant, toast.sessionID])).toEqual([["warning", "ses_1"]])
    expect(t.handlers.size).toBe(0)
  })

  it("#given a subscription #when it is disposed #then the handler is removed", () => {
    // given
    const t = outputContext()
    const unsubscribe = showMemoryCommandOutput(t.context)
    // when
    unsubscribe()
    // then
    expect(t.handlers.size).toBe(0)
  })
})

describe("OpenCode 2 TUI ulw-loop notice", () => {
  it("#given a stop notice from the server #when it arrives #then the session gets a warning toast until unsubscribed", () => {
    // given
    const handlers = new Map<string, (event: { readonly data: unknown }) => void>()
    const toasts: unknown[] = []
    const close = showUlwLoopNotices({
      data: {
        on: (type, handler) => {
          handlers.set(type, handler)
          return () => void handlers.delete(type)
        },
      },
      ui: { dialog: { alert: async () => {} }, toast: { show: (options) => void toasts.push(options) } },
    })

    // when
    handlers.get(ULW_LOOP_NOTICE_EVENT_TYPE)?.({ data: { sessionID: "ses_a", text: "stopped" } })
    handlers.get(ULW_LOOP_NOTICE_EVENT_TYPE)?.({ data: { sessionID: "ses_a" } })
    close()

    // then
    expect(toasts).toEqual([{ title: "ulw-loop", message: "stopped", variant: "warning", sessionID: "ses_a" }])
    expect(handlers.size).toBe(0)
  })
})

describe("OpenCode 2 TUI composer slots", () => {
  async function claimedSlots(options: Record<string, unknown>, throwOn?: string): Promise<string[]> {
    const claims: string[] = []
    const context = {
      options,
      location: undefined,
      ui: {
        toast: { show: () => undefined },
        dialog: { alert: async () => undefined },
        slot: (claim: { readonly append?: string }) => {
          if (claim.append === throwOn) throw new Error("slot unavailable")
          claims.push(claim.append ?? "other")
          return () => undefined
        },
      },
      data: { on: () => () => undefined },
      storage: { memory: () => [{ revision: 0 }, () => undefined] },
      client: { rpc: () => ({ status: async () => ({}) }) },
      theme: { text: { base: "white" } },
    }
    const setup: unknown = Reflect.get(tuiModule, "setup")
    if (typeof setup !== "function") throw new Error("setup missing")
    const close: unknown = await setup(context)
    if (typeof close === "function") close()
    return claims
  }

  it("#given default or legacy task panel options #when the TUI starts #then only the workflow panel claims the composer top", async () => {
    // given
    const defaults = {}
    const legacy = { "omo-task-panel-enabled": true }

    // when
    const withDefaults = await claimedSlots(defaults)
    const withLegacy = await claimedSlots(legacy)

    // then
    expect(withDefaults.filter((path) => path === "session.composer.top")).toHaveLength(1)
    expect(withLegacy.filter((path) => path === "session.composer.top")).toHaveLength(1)
  })

  it("#given the slot surface #when the TUI starts #then it claims the sidebar content for the progress panel", async () => {
    // when
    const claims = await claimedSlots({})

    // then
    expect(claims).toContain("sidebar.content")
  })

  it("#given the progress slot fails #when the TUI starts #then the remaining panels still register", async () => {
    // when
    const claims = await claimedSlots({}, "sidebar.content")

    // then
    expect(claims).toContain("session.composer.top")
    expect(claims).toContain("prompt.footer.status")
  })

  it("#given the slot surface #when the TUI starts #then it claims the sidebar footer for session usage", async () => {
    // when
    const claims = await claimedSlots({})

    // then
    expect(claims).toContain("sidebar.footer")
  })
})
