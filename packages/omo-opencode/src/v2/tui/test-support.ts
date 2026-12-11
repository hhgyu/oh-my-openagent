import type { SlotClaim } from "@opencode/plugin/tui/context"
import type { ModelsPanelHost } from "./models-panel"

export type FakePanelHost = ModelsPanelHost & {
  readonly claims: SlotClaim<"sidebar.content">[]
  readonly released: () => number
  readonly revision: (key: string) => unknown
  readonly render: () => unknown
}

export function createFakePanelHost(theme: unknown = {}): FakePanelHost {
  const claims: SlotClaim<"sidebar.content">[] = []
  const memories = new Map<string, object>()
  let released = 0
  return {
    location: { directory: "/tmp/project" },
    theme,
    storage: {
      memory: <Value extends object>(key: string, options: { readonly initial: Value }) => {
        const value = { ...options.initial }
        memories.set(key, value)
        return [
          value,
          (mutation: (draft: Value) => void) => {
            mutation(value)
          },
        ] as const
      },
    },
    ui: {
      slot: (claim) => {
        claims.push(claim)
        return () => {
          released++
        }
      },
    },
    claims,
    released: () => released,
    revision: (key) => Reflect.get(memories.get(key) ?? {}, "revision"),
    render: () => {
      const accessor = claims.at(-1)?.render({ sessionID: "ses_fake" })
      return typeof accessor === "function" ? accessor() : accessor
    },
  }
}

export type SolidNode = { readonly tag: string; readonly props: Record<string, unknown>; readonly children: unknown[] }

export const solidNodeFactory = {
  createElement: (tag: string): SolidNode => ({ tag, props: {}, children: [] }),
  insert: (parent: SolidNode, child: SolidNode | string) => parent.children.push(child),
  setProp: (node: SolidNode, name: string, value: unknown) => {
    node.props[name] = value
  },
}

export function textValues(node: unknown): string[] {
  if (typeof node === "string") return [node]
  if (typeof node !== "object" || node === null) return []
  const children = Reflect.get(node, "children")
  return Array.isArray(children) ? children.flatMap(textValues) : []
}
