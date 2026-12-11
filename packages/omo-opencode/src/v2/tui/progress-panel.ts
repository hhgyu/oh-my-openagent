import type { Context, SlotClaim, Storage } from "@opencode/plugin/tui/context"
import { createElement } from "@opentui/solid"
import { POLL_INTERVAL_MS } from "../../features/tui-sidebar/constants"
import { buildViewNodes } from "../../features/tui-sidebar/render-view"
import type { AgentRow, LoopState, RosterRow, SidebarView } from "../../features/tui-sidebar/state-types"
import { ULW_LOOP_UPDATED_EVENT_TYPE, ulwLoopStatusRpc, ulwLoopStatusSchema, type UlwLoopStatus } from "../rpc/ulw-loop"
import { modelsView } from "./models-panel"
import { loadModelsRoster } from "./models-roster"
import { materialize, panelTheme, type PanelTheme } from "./panel-runtime"
import { createSessionStatusView } from "./session-status-view"

type SessionInfoView = {
  readonly agent?: string
  readonly title?: string
  readonly location?: { readonly directory: string }
}

type SessionMessageView = {
  readonly type: string
  readonly finish?: string
  readonly error?: unknown
  readonly time: { readonly created: number }
}

export type ProgressSessions = {
  family(sessionID: string): readonly string[]
  status(sessionID: string): "idle" | "running"
  get(sessionID: string): SessionInfoView | undefined
  readonly message: { list(sessionID: string): readonly SessionMessageView[] }
}

export type ProgressPanelHost = {
  readonly location: { readonly directory: string } | undefined
  readonly theme: unknown
  readonly storage: Pick<Storage, "memory">
  readonly ui: { readonly slot: (claim: SlotClaim<"sidebar.content">) => () => void }
  readonly data: {
    readonly session: ProgressSessions
    readonly location: {
      readonly agent: {
        list(location?: {
          readonly directory: string
        }): readonly { readonly id: string; readonly name: string }[] | undefined
      }
    }
  }
}

export type UlwStatusFeed = {
  select(sessionID: string): void
  snapshot(): UlwLoopStatus | undefined
  close(): void
}

export type ProgressPanelDeps = {
  readonly ulw: (changed: () => void) => UlwStatusFeed
  readonly loadModels?: (directory: string) => readonly RosterRow[]
  readonly schedule?: (refresh: () => void) => () => void
  readonly warn?: (message: string) => void
  readonly render?: (view: SidebarView, theme: PanelTheme) => unknown
  readonly renderEmpty?: () => unknown
}

export type ProgressSnapshot = {
  readonly models: readonly RosterRow[]
  readonly agents: readonly AgentRow[]
  readonly loop: LoopState
}

export function progressView(snapshot: ProgressSnapshot): SidebarView {
  if (snapshot.agents.length === 0 && snapshot.loop.kind !== "live") return modelsView(snapshot.models)
  return {
    kind: "active",
    loop: snapshot.loop,
    agents: snapshot.agents.length === 0 ? { kind: "none" } : { kind: "list", agents: snapshot.agents },
    jobs: { kind: "none" },
    configBanner: { kind: "none" },
  }
}

export function loopState(status: UlwLoopStatus | undefined): LoopState {
  return status?.active === true && status.progress !== undefined
    ? { kind: "live", ...status.progress }
    : { kind: "none" }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined
}

function latestMessage(messages: readonly SessionMessageView[]): SessionMessageView | undefined {
  let latest: SessionMessageView | undefined
  for (const message of messages)
    if (latest === undefined || message.time.created >= latest.time.created) latest = message
  return latest
}

function isTerminalAssistant(message: SessionMessageView | undefined): boolean {
  if (message?.type !== "assistant") return false
  return message.finish === "stop" || message.finish === "error" || message.error !== undefined
}

export function readAgents(
  sessions: ProgressSessions,
  sessionID: string,
  nameFor: (info: SessionInfoView | undefined, id: string) => string,
): readonly AgentRow[] {
  return sessions
    .family(sessionID)
    .filter((id) => sessions.status(id) === "running" && !isTerminalAssistant(latestMessage(sessions.message.list(id))))
    .map((id): AgentRow => ({ name: nameFor(sessions.get(id), id), status: "running" }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
}

function everyPoll(refresh: () => void): () => void {
  const timer = setInterval(refresh, POLL_INTERVAL_MS)
  return () => clearInterval(timer)
}

function renderView(view: SidebarView, theme: PanelTheme): unknown {
  const [root] = buildViewNodes(view, theme)
  return root === undefined ? createElement("box") : materialize(root)
}

export function mountProgressPanel(host: ProgressPanelHost, deps: ProgressPanelDeps): () => void {
  const baseDirectory = host.location?.directory ?? process.cwd()
  const loadModels = deps.loadModels ?? loadModelsRoster
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  const render = deps.render ?? renderView
  const renderEmpty = deps.renderEmpty ?? (() => createElement("box"))
  const [state, update] = host.storage.memory("omo.progress.panel", { initial: { revision: 0 } })

  // A persistent failure repeats on every poll; report each distinct message once per scope.
  const failures = new Map<string, string>()
  const fail = (scope: string, error: unknown): void => {
    const message = `[oh-my-openagent/v2] ${scope}: ${error instanceof Error ? error.message : String(error)}`
    if (failures.get(scope) !== message) warn(message)
    failures.set(scope, message)
  }

  const nameFor = (info: SessionInfoView | undefined, id: string): string => {
    const agent = nonEmpty(info?.agent)
    if (agent === undefined) return nonEmpty(info?.title) ?? nonEmpty(id) ?? "unknown"
    try {
      const name = host.data.location.agent.list(info?.location)?.find((entry) => entry.id === agent)?.name
      failures.delete("agent names unavailable")
      return nonEmpty(name) ?? agent
    } catch (error) {
      fail("agent names unavailable", error)
      return agent
    }
  }

  let sessionID: string | undefined
  let snapshotSessionID: string | undefined
  let models: readonly RosterRow[] = []
  let view: SidebarView = modelsView(models)
  let key = ""
  let released = false
  let scheduled = false

  const refresh = (): void => {
    scheduled = false
    const current = sessionID
    if (released || current === undefined) return
    try {
      const directory = host.data.session.get(current)?.location?.directory ?? baseDirectory
      const agents = readAgents(host.data.session, current, nameFor)
      const loop = loopState(feed.snapshot())
      if (agents.length === 0 && loop.kind !== "live") {
        // Activity has ended: show the idle view even when the roster cannot load (last rows, else empty).
        try {
          models = loadModels(directory)
          failures.delete("models roster unavailable")
        } catch (error) {
          fail("models roster unavailable", error)
        }
      }
      const next = progressView({ models, agents, loop })
      const nextKey = JSON.stringify([current, next])
      failures.delete("progress panel refresh failed")
      // Selecting a session clears its snapshot, so an unchanged view still has to be committed again.
      if (nextKey === key && snapshotSessionID === current) return
      view = next
      key = nextKey
      snapshotSessionID = current
      update((draft) => {
        draft.revision++
      })
    } catch (error) {
      fail("progress panel refresh failed", error)
    }
  }

  const schedule = (): void => {
    if (released || scheduled) return
    scheduled = true
    queueMicrotask(refresh)
  }

  const feed = deps.ulw(schedule)
  let stop: (() => void) | undefined
  let releaseSlot: () => void
  try {
    stop = (deps.schedule ?? everyPoll)(refresh)
    releaseSlot = host.ui.slot({
      append: "sidebar.content",
      render: (input) => () => {
        void state.revision
        if (input.sessionID !== sessionID) {
          sessionID = input.sessionID
          snapshotSessionID = undefined
          feed.select(input.sessionID)
        }
        if (snapshotSessionID !== input.sessionID) {
          schedule()
          return renderEmpty()
        }
        return render(view, panelTheme(host.theme))
      },
    })
  } catch (error) {
    stop?.()
    feed.close()
    throw error
  }

  return () => {
    if (released) return
    released = true
    try {
      stop?.()
      releaseSlot()
    } finally {
      feed.close()
    }
  }
}

export function registerProgressPanel(context: Context): () => void {
  return mountProgressPanel(context, {
    ulw: (changed) =>
      createSessionStatusView({
        schema: ulwLoopStatusSchema,
        name: "ULW progress",
        load: (sessionID, signal) =>
          context.client.rpc(ulwLoopStatusRpc).status({ sessionID }, { signal, location: context.location }),
        subscribe: (handler) => context.data.on(ULW_LOOP_UPDATED_EVENT_TYPE, (event) => handler(event.data)),
        changed,
      }),
  })
}
