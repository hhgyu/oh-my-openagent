import { describe, expect, it } from "bun:test"

import type { Context } from "@opencode/plugin/tui/context"
import { buildViewNodes } from "../../features/tui-sidebar/render-view"
import { materialize, panelTheme, type MaterializeFactory } from "./panel-runtime"
import { registerModelsPanel } from "./models-panel"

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

const nestedTheme = {
  text: {
    base: "base",
    muted: "muted",
    action: { primary: { base: "accent" } },
    feedback: {
      info: { base: "info" },
      success: { base: "success" },
      error: { base: "error" },
      warning: { base: "warning" },
    },
  },
  border: { base: "border" },
}

function textValues(node: unknown): string[] {
  if (typeof node === "string") return [node]
  if (node === null || typeof node !== "object") return []
  const children = (node as { readonly children?: readonly unknown[] }).children ?? []
  return children.flatMap(textValues)
}

describe("v2 panel runtime", () => {
  it("#given a nested host theme #when mapping it #then it uses the feedback, action and border tokens", () => {
    // when
    const theme = panelTheme({ theme: nestedTheme } as unknown as Context)

    // then
    expect(theme).toEqual({
      text: "base",
      textMuted: "muted",
      info: "info",
      success: "success",
      error: "error",
      warning: "warning",
      accent: "accent",
      borderSubtle: "border",
    })
  })

  it("#given a view node #when materializing it #then it builds the nested Solid tree", () => {
    // when
    const node = materialize(
      {
        kind: "box",
        props: { borderColor: "border" },
        children: [{ kind: "text", props: { fg: "base" }, text: "Models" }],
      },
      factory,
    ) as unknown as SolidNode

    // then
    expect(node.tag).toBe("box")
    expect(node.props).toEqual({ borderColor: "border" })
    expect(node.children).toHaveLength(1)
    const child = node.children[0] as SolidNode
    expect(child.tag).toBe("text")
    expect(child.props).toEqual({ fg: "base" })
    expect(child.children).toEqual(["Models"])
  })

  it("#given the sidebar slot #when the models panel renders #then it maps the theme and materializes the roster", () => {
    // given
    let claim: { readonly render: () => () => unknown } | undefined
    const state = { revision: 0 }
    const context = {
      location: { directory: "/tmp" },
      theme: nestedTheme,
      storage: {
        memory: () => [
          state,
          (update: (draft: { revision: number }) => void) => {
            update(state)
          },
        ],
      },
      ui: {
        slot: (next: { readonly render: () => () => unknown }) => {
          claim = next
          return () => undefined
        },
      },
    } as unknown as Context

    // when
    const close = registerModelsPanel(context, {
      load: () => [{ label: "oracle", model: "gpt-6.2-sol" }],
      refreshMs: 60_000,
      render: (view, theme) => {
        const [root] = buildViewNodes(view, theme)
        return root === undefined ? undefined : materialize(root, factory)
      },
    })
    const node = claim?.render()() as SolidNode

    // then
    expect(node?.tag).toBe("box")
    expect(node?.props.borderColor).toBe("border")
    expect(textValues(node)).toContain("Models")
    expect(textValues(node)).toContain("oracle gpt-6.2-sol")
    close()
  })
})
