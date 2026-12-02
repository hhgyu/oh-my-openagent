import type { Context } from "@opencode/plugin/tui/context"
import { createElement, insert, setProp } from "@opentui/solid"
import type { ViewNode } from "../../features/tui-sidebar/element-helpers"
import { materializeNode, type SolidRuntime } from "../../features/tui-sidebar/materialize"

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

type FeedbackTheme = {
  readonly base?: unknown
}

type ThemeLike = {
  readonly text: {
    readonly base: unknown
    readonly muted?: unknown
    readonly action?: { readonly primary?: { readonly base?: unknown } }
    readonly feedback?: {
      readonly error?: FeedbackTheme
      readonly warning?: FeedbackTheme
      readonly success?: FeedbackTheme
      readonly info?: FeedbackTheme
    }
  }
  readonly border?: { readonly base?: unknown }
}

export function panelTheme(context: Context): PanelTheme {
  const theme = context.theme as unknown as ThemeLike
  const text = theme.text.base
  const muted = theme.text.muted ?? text
  const feedback = theme.text.feedback
  return {
    text,
    textMuted: muted,
    info: feedback?.info?.base ?? muted,
    success: feedback?.success?.base ?? text,
    error: feedback?.error?.base ?? text,
    warning: feedback?.warning?.base ?? text,
    accent: theme.text.action?.primary?.base ?? text,
    borderSubtle: theme.border?.base ?? text,
  }
}

type SolidNode = ReturnType<typeof createElement>

export type MaterializeFactory = SolidRuntime<SolidNode>

const defaultFactory: MaterializeFactory = { createElement, insert, setProp }

export function materialize(node: ViewNode, factory: MaterializeFactory = defaultFactory): SolidNode {
  return materializeNode(node, factory)
}
