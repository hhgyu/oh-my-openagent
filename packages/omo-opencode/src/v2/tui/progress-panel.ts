import type { Context } from "@opencode/plugin/tui/context"
import { createElement } from "@opentui/solid"
import { POLL_INTERVAL_MS } from "../../features/tui-sidebar/constants"
import { viewKey } from "../../features/tui-sidebar/compute-view"
import { readSessionLoop } from "../../features/tui-sidebar/loop-reader"
import { buildViewNodes } from "../../features/tui-sidebar/render-view"
import { resolveRoster } from "../../features/tui-sidebar/roster-resolver"
import type { AgentRow, LoopState, RosterRow, SidebarView } from "../../features/tui-sidebar/state-types"
import { modelsView } from "./models-panel"
import { materialize, panelTheme, type PanelTheme } from "./panel-runtime"

type SessionLocation = {
  readonly directory: string
}

type SessionInfoLike = {
  readonly agent?: string
  readonly title?: string
  readonly location?: SessionLocation
}

type SessionMessageLike = {
  readonly type: string
  readonly finish?: string
  readonly error?: {
    readonly type?: string
  }
  readonly time?: {
    readonly created?: number
  }
}

type SessionReader = {
  family(sessionID: string): readonly string[]
  status(sessionID: string): "idle" | "running"
  get(sessionID: string): SessionInfoLike | undefined
  readonly messages?: (sessionID: string) => readonly SessionMessageLike[]
}

type AgentInfoLike = {
  readonly id: string
  readonly name?: string
}

type AgentReader = {
  list(location?: SessionLocation): readonly AgentInfoLike[] | undefined
}

type AgentNameResolver = (info: SessionInfoLike | undefined, id: string) => string
type PanelRender = (view: SidebarView, theme: PanelTheme) => unknown

export type ProgressSnapshot = {
  readonly models: readonly RosterRow[]
  readonly agents: readonly AgentRow[]
  readonly loop: LoopState
}

export type ProgressPanelOptions = {
  readonly loadModels?: (directory: string) => readonly RosterRow[]
  readonly loadAgents?: (sessionID: string) => readonly AgentRow[]
  readonly loadLoop?: (directory: string, sessionID: string) => LoopState
  readonly render?: PanelRender
  readonly renderEmpty?: () => unknown
  readonly refreshMs?: number
  readonly theme?: PanelTheme
}

export function progressView(snapshot: ProgressSnapshot): SidebarView {
  const active = snapshot.agents.length > 0 || snapshot.loop.kind === "live"
  if (!active) return modelsView(snapshot.models)
  return {
    kind: "active",
    loop: snapshot.loop,
    agents: snapshot.agents.length === 0 ? { kind: "none" } : { kind: "list", agents: snapshot.agents },
    jobs: { kind: "none" },
    configBanner: { kind: "none" },
  }
}

function sessionReader(context: Context): SessionReader | undefined {
  return (context as unknown as { readonly data?: { readonly session?: SessionReader } }).data?.session
}

function agentReader(context: Context): AgentReader | undefined {
  return (context as unknown as { readonly data?: { readonly location?: { readonly agent?: AgentReader } } }).data
    ?.location?.agent
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined
}

function defaultAgentName(info: SessionInfoLike | undefined, id: string): string {
  return nonEmpty(info?.agent) ?? nonEmpty(info?.title) ?? nonEmpty(id) ?? "unknown"
}

function agentNameResolver(context: Context): AgentNameResolver {
  const reader = agentReader(context)
  return (info, id) => {
    const direct = nonEmpty(info?.agent)
    if (direct === undefined) return nonEmpty(info?.title) ?? nonEmpty(id) ?? "unknown"

    let agents: readonly AgentInfoLike[] | undefined
    try {
      agents = reader?.list(info?.location)
    } catch {
      agents = undefined
    }

    const match = agents?.find((agent) => agent.id === direct)
    return nonEmpty(match?.name) ?? direct
  }
}

function readSessionInfo(session: SessionReader | undefined, sessionID: string): SessionInfoLike | undefined {
  if (session === undefined) return undefined
  try {
    return session.get(sessionID)
  } catch {
    return undefined
  }
}

function latestMessage(session: SessionReader, sessionID: string): SessionMessageLike | undefined {
  if (session.messages === undefined) return undefined
  let messages: readonly SessionMessageLike[]
  try {
    messages = session.messages(sessionID)
  } catch {
    return undefined
  }

  let latest: SessionMessageLike | undefined
  let latestCreated = Number.NEGATIVE_INFINITY
  for (const message of messages) {
    const created = message.time?.created ?? 0
    if (latest === undefined || created >= latestCreated) {
      latest = message
      latestCreated = created
    }
  }
  return latest
}

function isTerminalAssistant(message: SessionMessageLike | undefined): boolean {
  if (message?.type !== "assistant") return false
  return message.finish === "stop" || message.finish === "error" || message.error !== undefined
}

export function readAgents(
  session: SessionReader | undefined,
  sessionID: string,
  nameFor: AgentNameResolver = defaultAgentName,
): readonly AgentRow[] {
  if (session === undefined) return []

  let ids: readonly string[]
  try {
    ids = session.family(sessionID)
  } catch {
    return []
  }

  const agents: AgentRow[] = []
  for (const id of ids) {
    let status: "idle" | "running"
    try {
      status = session.status(id)
    } catch {
      continue
    }
    if (status !== "running") continue
    if (isTerminalAssistant(latestMessage(session, id))) continue

    let info: SessionInfoLike | undefined
    try {
      info = session.get(id)
    } catch {
      info = undefined
    }
    agents.push({ name: nameFor(info, id), status: "running" })
  }

  return agents.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
}

export function registerProgressPanel(context: Context, options: ProgressPanelOptions = {}): () => void {
  const baseDirectory = context.location?.directory ?? process.cwd()
  const loadModels = options.loadModels ?? resolveRoster
  const session = sessionReader(context)
  const resolveName = agentNameResolver(context)
  const loadAgents = options.loadAgents ?? ((sessionID: string) => readAgents(session, sessionID, resolveName))
  const loadLoop = options.loadLoop ?? readSessionLoop
  const renderPanel: PanelRender =
    options.render ??
    ((view, activeTheme) => {
      const [root] = buildViewNodes(view, activeTheme)
      return root === undefined ? createElement("box") : materialize(root)
    })
  const renderEmpty: () => unknown = options.renderEmpty ?? (() => createElement("box"))
  const refreshMs = options.refreshMs ?? POLL_INTERVAL_MS
  const [state, update] = context.storage.memory("omo.progress.panel", { initial: { revision: 0 } })

  let sessionID: string | undefined
  let snapshotSessionID: string | undefined
  let models: readonly RosterRow[] = []
  let agents: readonly AgentRow[] = []
  let loop: LoopState = { kind: "none" }
  let key = ""
  let released = false
  let scheduled = false

  const refresh = (): void => {
    if (released) return
    scheduled = false
    const currentID = sessionID
    if (currentID === undefined) return

    try {
      const info = readSessionInfo(session, currentID)
      const directory = info?.location?.directory ?? baseDirectory
      const nextAgents = loadAgents(currentID)
      const nextLoop = loadLoop(directory, currentID)
      const active = nextAgents.length > 0 || nextLoop.kind === "live"
      const nextModels = active ? models : loadModels(directory)
      const nextKey = `${currentID}\u0000${viewKey(progressView({ models: nextModels, agents: nextAgents, loop: nextLoop }))}`
      if (nextKey === key) return

      models = nextModels
      agents = nextAgents
      loop = nextLoop
      key = nextKey
      snapshotSessionID = currentID
      update((draft) => {
        draft.revision++
      })
    } catch {}
  }

  const schedule = (): void => {
    if (released || scheduled) return
    scheduled = true
    queueMicrotask(refresh)
  }

  const timer = setInterval(refresh, refreshMs)
  let releaseSlot: (() => void) | undefined
  try {
    releaseSlot = context.ui.slot({
      append: "sidebar.content",
      render: (input) => {
        return () => {
          void state.revision
          if (input.sessionID !== sessionID) {
            sessionID = input.sessionID
            snapshotSessionID = undefined
            schedule()
            return renderEmpty() as ReturnType<typeof createElement>
          }
          if (snapshotSessionID !== input.sessionID) {
            schedule()
            return renderEmpty() as ReturnType<typeof createElement>
          }

          const activeTheme = options.theme ?? panelTheme(context)
          return renderPanel(progressView({ models, agents, loop }), activeTheme) as ReturnType<typeof createElement>
        }
      },
    })
  } catch (error) {
    clearInterval(timer)
    throw error
  }

  return () => {
    released = true
    clearInterval(timer)
    releaseSlot?.()
  }
}
