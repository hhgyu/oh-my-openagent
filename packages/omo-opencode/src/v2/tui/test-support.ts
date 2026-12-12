import type { SlotClaim } from "@opencode/plugin/tui/context"
import type { UlwLoopStatus } from "../rpc/ulw-loop"
import type { ProgressPanelHost, ProgressSessions, UlwStatusFeed } from "./progress-panel"

type SessionMessage = ReturnType<ProgressSessions["message"]["list"]>[number]

export type FakeSession = {
  readonly status?: "idle" | "running"
  readonly agent?: string
  readonly title?: string
  readonly directory?: string
  readonly messages?: readonly SessionMessage[]
}

export type FakePanelHost = ProgressPanelHost & {
  readonly claims: SlotClaim<"sidebar.content">[]
  readonly sessions: Map<string, FakeSession>
  readonly families: Map<string, readonly string[]>
  readonly agentNames: { list: () => readonly { readonly id: string; readonly name: string }[] | undefined }
  readonly released: () => number
  readonly revision: (key: string) => unknown
  readonly render: (sessionID: string) => unknown
}

export function createFakePanelHost(theme: unknown = {}): FakePanelHost {
  const claims: SlotClaim<"sidebar.content">[] = []
  const memories = new Map<string, object>()
  const sessions = new Map<string, FakeSession>()
  const families = new Map<string, readonly string[]>()
  const agentNames: FakePanelHost["agentNames"] = { list: () => [] }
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
    data: {
      session: {
        family: (sessionID) => families.get(sessionID) ?? [sessionID],
        status: (sessionID) => sessions.get(sessionID)?.status ?? "idle",
        get: (sessionID) => {
          const session = sessions.get(sessionID)
          if (session === undefined) return undefined
          return {
            ...(session.agent === undefined ? {} : { agent: session.agent }),
            ...(session.title === undefined ? {} : { title: session.title }),
            ...(session.directory === undefined ? {} : { location: { directory: session.directory } }),
          }
        },
        message: { list: (sessionID) => sessions.get(sessionID)?.messages ?? [] },
      },
      location: { agent: { list: () => agentNames.list() } },
    },
    claims,
    sessions,
    families,
    agentNames,
    released: () => released,
    revision: (key) => Reflect.get(memories.get(key) ?? {}, "revision"),
    render: (sessionID) => {
      const accessor = claims.at(-1)?.render({ sessionID })
      return typeof accessor === "function" ? accessor() : accessor
    },
  }
}

export type FakeUlwFeed = UlwStatusFeed & {
  readonly selected: string[]
  readonly closed: () => boolean
  readonly publish: (status: UlwLoopStatus) => void
  readonly connect: (changed: () => void) => UlwStatusFeed
}

export function createFakeUlwFeed(): FakeUlwFeed {
  const statuses = new Map<string, UlwLoopStatus>()
  const selected: string[] = []
  let changed: () => void = () => undefined
  let closed = false
  const feed: FakeUlwFeed = {
    selected,
    closed: () => closed,
    select: (sessionID) => {
      selected.push(sessionID)
      changed()
    },
    snapshot: () => {
      const current = selected.at(-1)
      return current === undefined ? undefined : statuses.get(current)
    },
    close: () => {
      closed = true
    },
    publish: (status) => {
      statuses.set(status.sessionID, status)
      changed()
    },
    connect: (next) => {
      changed = next
      return feed
    },
  }
  return feed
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
