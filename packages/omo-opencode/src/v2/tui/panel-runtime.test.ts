import { describe, expect, it } from "bun:test"

import type { Context } from "@opencode/plugin/tui/context"
import { materialize, panelTheme, type MaterializeFactory } from "./panel-runtime"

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
})
