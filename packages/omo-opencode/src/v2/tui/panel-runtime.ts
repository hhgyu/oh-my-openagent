import { createElement, insert, setProp } from "@opentui/solid"
import type { ViewNode } from "../../features/tui-sidebar/element-helpers"
import { materializeNode } from "../../features/tui-sidebar/materialize"

export type PanelTheme = {
  readonly text: unknown
  readonly textMuted: unknown
  readonly info: unknown
  readonly success: unknown
  readonly error: unknown
  readonly warning: unknown
  readonly accent: unknown
  readonly borderSubtle: unknown
}

function token(value: unknown, ...path: readonly string[]): unknown {
  let current = value
  for (const key of path) {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, key)) return undefined
    current = (current as Readonly<Record<string, unknown>>)[key]
  }
  return current
}

export function panelTheme(theme: unknown): PanelTheme {
  const text = token(theme, "text", "base")
  const muted = token(theme, "text", "muted") ?? text
  return {
    text,
    textMuted: muted,
    info: token(theme, "text", "feedback", "info", "base") ?? muted,
    success: token(theme, "text", "feedback", "success", "base") ?? text,
    error: token(theme, "text", "feedback", "error", "base") ?? text,
    warning: token(theme, "text", "feedback", "warning", "base") ?? text,
    accent: token(theme, "text", "action", "primary", "base") ?? text,
    borderSubtle: token(theme, "border", "base") ?? text,
  }
}

export function materialize(node: ViewNode): ReturnType<typeof createElement> {
  return materializeNode(node, { createElement, insert, setProp })
}
