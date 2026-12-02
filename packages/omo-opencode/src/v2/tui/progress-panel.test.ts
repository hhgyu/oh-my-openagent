import { describe, expect, it } from "bun:test"

import type { Context } from "@opencode/plugin/tui/context"
import { buildViewNodes, describeView } from "../../features/tui-sidebar/render-view"
import type { LoopState } from "../../features/tui-sidebar/state-types"
import { materialize, panelTheme, type MaterializeFactory } from "./panel-runtime"
import { progressView, readAgents, registerProgressPanel } from "./progress-panel"

const theme = {
  text: "text",
  textMuted: "muted",
  info: "info",
  success: "success",
  error: "error",
  warning: "warning",
  accent: "accent",
  borderSubtle: "border",
}

type SolidNode = {
  readonly tag: string
  readonly props: Record<string, unknown>
  readonly children: unknown[]
}

const factory: MaterializeFactory = {
  createElement: (tag) =>
    ({ tag, props: {}, children: [] }) as unknown as ReturnType<MaterializeFactory["createElement"]>,
  insert: (parent, child) => {
    ;(parent as unknown as SolidNode).children.push(child)
  },
  setProp: (node, name, value) => {
    ;(node as unknown as { props: Record<string, unknown> }).props[name] = value
  },
}

function textValues(node: unknown): string[] {
  if (typeof node === "string") return [node]
  if (node === null || typeof node !== "object") return []
  const children = (node as { readonly children?: readonly unknown[] }).children ?? []
  return children.flatMap(textValues)
}

type FakeMessage = {
  readonly type: string
  readonly finish?: string
  readonly error?: { readonly type?: string }
  readonly time?: { readonly created?: number }
}

type FakeSession = {
  family(sessionID: string): readonly string[]
  status(sessionID: string): "idle" | "running"
  get(
    sessionID: string,
  ):
    { readonly agent?: string; readonly title?: string; readonly location?: { readonly directory: string } } | undefined
  readonly messages?: (sessionID: string) => readonly FakeMessage[]
}

type Claim = {
  readonly append?: string
  render(input: { readonly sessionID: string }): () => unknown
}

function contextWith(
  options: {
    readonly session?: FakeSession
    readonly agents?: readonly { readonly id: string; readonly name: string }[]
  } = {},
): { readonly context: Context; readonly claims: Claim[] } {
  const claims: Claim[] = []
  const memory = { revision: 0 }
  const context = {
    location: { directory: "/repo/base" },
    ui: {
      slot: (claim: Claim) => {
        claims.push(claim)
        return () => undefined
      },
    },
    storage: {
      memory: () => [
        memory,
        (update: (draft: { revision: number }) => void) => {
          update(memory)
        },
      ],
    },
    theme: {
      text: {
        base: "text",
        muted: "muted",
        action: { primary: { base: "accent" } },
        feedback: {
          error: { base: "error" },
          warning: { base: "warning" },
          success: { base: "success" },
          info: { base: "info" },
        },
      },
      border: { base: "border" },
    },
    data: {
      session: options.session,
      location: { agent: { list: () => options.agents } },
    },
  } as unknown as Context
  return { context, claims }
}

describe("v2 progress panel", () => {
  it("#given running agents #when building the view #then the active view replaces the Models roster", () => {
    // given
    const view = progressView({
      models: [{ label: "oracle", model: "gpt-6.2-sol" }],
      agents: [{ name: "oracle", status: "running" }],
      loop: { kind: "none" },
    })

    // when
    const description = describeView(view)

    // then
    expect(description).toContain("Agents")
    expect(description).toContain("oracle running")
    expect(description).not.toContain("Models")
  })

  it("#given a session family #when reading agents #then each running session is listed without dedupe", () => {
    // given
    const reader = {
      family: () => ["root", "child-a", "child-b", "child-c"] as const,
      status: (id: string): "idle" | "running" => (id === "root" ? "idle" : "running"),
      get: (id: string) => ({ agent: id === "child-c" ? "librarian" : "oracle" }),
    }

    // when
    const agents = readAgents(reader, "root")

    // then
    expect(agents).toEqual([
      { name: "librarian", status: "running" },
      { name: "oracle", status: "running" },
      { name: "oracle", status: "running" },
    ])
  })

  it("#given an interrupted child still reported as running #when reading agents #then it is not listed", () => {
    // given
    const reader: FakeSession = {
      family: () => ["active", "aborted"],
      status: () => "running",
      get: (id) => ({ agent: id }),
      messages: (id) =>
        id === "aborted"
          ? [{ type: "assistant", finish: "error", error: { type: "aborted" }, time: { created: 2 } }]
          : [{ type: "assistant", finish: "tool-calls", time: { created: 1 } }],
    }

    // when
    const agents = readAgents(reader, "root")

    // then
    expect(agents).toEqual([{ name: "active", status: "running" }])
  })

  it("#given a live ULW loop #when building the view #then it renders the goal counters", () => {
    // given
    const loop: LoopState = {
      kind: "live",
      goalsDone: 1,
      goalsTotal: 2,
      pass: 3,
      fail: 1,
      pending: 2,
      blocked: 0,
      activeGoal: "Port the panel",
    }

    // when
    const description = describeView(progressView({ models: [], agents: [], loop }))

    // then
    expect(description).toContain("ULW")
    expect(description).toContain("goals 1/2")
    expect(description).toContain("active Port the panel")
  })

  it("#given no running agents or loop #when building the view #then it falls back to the Models roster", () => {
    // given
    const view = progressView({
      models: [{ label: "oracle", model: "gpt-6.2-sol" }],
      agents: [],
      loop: { kind: "none" },
    })

    // when
    const [root] = buildViewNodes(view, theme)

    // then
    expect(root?.children?.[0]?.text).toBe("Models")
    expect(describeView(view)).toContain("oracle gpt-6.2-sol")
  })

  it("#given the slot surface #when registering #then it claims sidebar content once", () => {
    // given
    const claims: string[] = []
    const context = {
      location: { directory: "/tmp/omo-progress-test" },
      ui: {
        slot: (claim: { readonly append?: string }) => {
          claims.push(claim.append ?? "other")
          return () => undefined
        },
      },
      storage: { memory: () => [{ revision: 0 }, () => undefined] },
      theme: { text: { base: "white" } },
    } as unknown as Context

    // when
    const close = registerProgressPanel(context, {
      loadModels: () => [],
      loadAgents: () => [],
      loadLoop: () => ({ kind: "none" }),
    })
    close()

    // then
    expect(claims).toEqual(["sidebar.content"])
  })

  it("#given the v2 theme tokens #when mapping the panel theme #then it uses feedback, action, and border tokens", () => {
    // given
    const { context } = contextWith()

    // when
    const mapped = panelTheme(context)

    // then
    expect(mapped).toEqual({
      text: "text",
      textMuted: "muted",
      info: "info",
      success: "success",
      error: "error",
      warning: "warning",
      accent: "accent",
      borderSubtle: "border",
    })
  })

  it("#given an empty agent id #when reading agents #then it falls back to a non-empty label", () => {
    // given
    const reader: FakeSession = {
      family: () => ["session"],
      status: () => "running",
      get: () => ({ agent: "", title: "Fallback" }),
    }

    // when
    const agents = readAgents(reader, "session")

    // then
    expect(agents).toEqual([{ name: "Fallback", status: "running" }])
  })

  it("#given a running session A and an idle session B #when switching #then B never renders A's agents", async () => {
    // given
    const session: FakeSession = {
      family: (id) => [id],
      status: (id) => (id === "A" ? "running" : "idle"),
      get: (id) => ({
        agent: id === "A" ? "oracle" : "librarian",
        location: { directory: id === "A" ? "/repo/a" : "/repo/b" },
      }),
    }
    const { context, claims } = contextWith({ session, agents: [{ id: "oracle", name: "Oracle" }] })
    const close = registerProgressPanel(context, {
      loadModels: (directory) =>
        directory === "/repo/b" ? [{ label: "librarian", model: "glm" }] : [{ label: "oracle", model: "sol" }],
      loadLoop: () => ({ kind: "none" }),
      render: (view) => describeView(view),
      renderEmpty: () => "",
    })

    try {
      // when
      const renderA = claims[0]!.render({ sessionID: "A" })
      expect(renderA()).toBe("")
      await Promise.resolve()
      expect(renderA()).toContain("Oracle running")

      const renderB = claims[0]!.render({ sessionID: "B" })
      expect(renderB()).toBe("")
      await Promise.resolve()

      // then
      expect(renderB()).not.toContain("Oracle")
      expect(renderB()).toContain("librarian glm")
    } finally {
      close()
    }
  })

  it("#given a theme change #when rendering again #then the panel uses the current theme", async () => {
    // given
    const session: FakeSession = {
      family: () => ["A"],
      status: () => "running",
      get: () => ({ agent: "oracle", location: { directory: "/repo/a" } }),
    }
    const { context, claims } = contextWith({ session, agents: [{ id: "oracle", name: "Oracle" }] })
    const close = registerProgressPanel(context, {
      loadModels: () => [],
      loadLoop: () => ({ kind: "none" }),
      render: (_view, activeTheme) => String(activeTheme.text),
      renderEmpty: () => "",
    })

    try {
      // when
      const render = claims[0]!.render({ sessionID: "A" })
      render()
      await Promise.resolve()
      expect(render()).toBe("text")

      ;(context.theme as unknown as { text: { base: string } }).text.base = "next"

      // then
      expect(render()).toBe("next")
    } finally {
      close()
    }
  })

  it("#given a live loop only for A #when switching to B #then B does not show A's ULW progress", async () => {
    // given
    const session: FakeSession = {
      family: (id) => [id],
      status: () => "idle",
      get: (id) => ({ location: { directory: id === "A" ? "/repo/a" : "/repo/b" } }),
    }
    const live: LoopState = {
      kind: "live",
      goalsDone: 1,
      goalsTotal: 2,
      pass: 1,
      fail: 0,
      pending: 1,
      blocked: 0,
      activeGoal: "A only",
    }
    const { context, claims } = contextWith({ session })
    const close = registerProgressPanel(context, {
      loadModels: (directory) => [{ label: directory === "/repo/a" ? "alpha" : "beta", model: "m" }],
      loadLoop: (_directory, id) => (id === "A" ? live : { kind: "none" }),
      render: (view) => describeView(view),
      renderEmpty: () => "",
    })

    try {
      // when
      const renderA = claims[0]!.render({ sessionID: "A" })
      expect(renderA()).toBe("")
      await Promise.resolve()
      expect(renderA()).toContain("ULW")

      const renderB = claims[0]!.render({ sessionID: "B" })
      expect(renderB()).toBe("")
      await Promise.resolve()

      // then
      expect(renderB()).not.toContain("ULW")
      expect(renderB()).toContain("beta m")
    } finally {
      close()
    }
  })

  it("#given the sidebar slot #when the progress panel renders #then it maps the theme and materializes the roster", async () => {
    // given
    const session: FakeSession = {
      family: () => ["A"],
      status: () => "idle",
      get: () => ({ location: { directory: "/repo/a" } }),
    }
    const { context, claims } = contextWith({ session })
    const close = registerProgressPanel(context, {
      loadModels: () => [{ label: "oracle", model: "gpt-6.2-sol" }],
      loadAgents: () => [],
      loadLoop: () => ({ kind: "none" }),
      render: (view, activeTheme) => {
        const [root] = buildViewNodes(view, activeTheme)
        return root === undefined ? undefined : materialize(root, factory)
      },
      renderEmpty: () => "",
    })

    try {
      // when
      const render = claims[0]!.render({ sessionID: "A" })
      expect(render()).toBe("")
      await Promise.resolve()
      const node = render() as SolidNode

      // then
      expect(node.tag).toBe("box")
      expect(node.props.borderColor).toBe("border")
      expect(textValues(node)).toContain("Models")
      expect(textValues(node)).toContain("oracle gpt-6.2-sol")
    } finally {
      close()
    }
  })
})
