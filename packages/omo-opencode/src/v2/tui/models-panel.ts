import type { SlotClaim, Storage } from "@opencode/plugin/tui/context"
import { createElement } from "@opentui/solid"
import { POLL_INTERVAL_MS } from "../../features/tui-sidebar/constants"
import { buildViewNodes } from "../../features/tui-sidebar/render-view"
import type { RosterRow, SidebarView } from "../../features/tui-sidebar/state-types"
import { loadModelsRoster } from "./models-roster"
import { materialize, panelTheme, type PanelTheme } from "./panel-runtime"

export type ModelsPanelHost = {
  readonly location: { readonly directory: string } | undefined
  readonly theme: unknown
  readonly storage: Pick<Storage, "memory">
  readonly ui: { readonly slot: (claim: SlotClaim<"sidebar.content">) => () => void }
}

export type ModelsPanelOptions = {
  readonly load?: (directory: string) => readonly RosterRow[]
  readonly schedule?: (refresh: () => void) => () => void
  readonly warn?: (message: string) => void
  readonly render?: (view: SidebarView, theme: PanelTheme) => unknown
}

export function modelsView(rows: readonly RosterRow[]): SidebarView {
  return {
    kind: "idle",
    roster: rows.length === 0 ? { kind: "empty" } : { kind: "rows", rows },
  }
}

function rowsKey(rows: readonly RosterRow[]): string {
  return JSON.stringify(rows.map((row) => [row.label, row.model]))
}

function everyPoll(refresh: () => void): () => void {
  const timer = setInterval(refresh, POLL_INTERVAL_MS)
  return () => clearInterval(timer)
}

function renderView(view: SidebarView, theme: PanelTheme): unknown {
  const [root] = buildViewNodes(view, theme)
  return root === undefined ? createElement("box") : materialize(root)
}

export function registerModelsPanel(host: ModelsPanelHost, options: ModelsPanelOptions = {}): () => void {
  const directory = host.location?.directory ?? process.cwd()
  const load = options.load ?? loadModelsRoster
  const warn = options.warn ?? ((message: string) => console.warn(message))
  const render = options.render ?? renderView
  const [state, update] = host.storage.memory("omo.models.panel", { initial: { revision: 0 } })

  let rows: readonly RosterRow[] = []
  let key = ""
  let failure: string | undefined
  let released = false

  const refresh = (): void => {
    if (released) return
    let next: readonly RosterRow[]
    try {
      next = load(directory)
    } catch (error) {
      const message = `[oh-my-openagent/v2] models roster unavailable: ${error instanceof Error ? error.message : String(error)}`
      // A broken config fails on every poll; report each distinct failure once.
      if (message !== failure) warn(message)
      failure = message
      return
    }
    failure = undefined
    const nextKey = rowsKey(next)
    if (nextKey === key) return
    rows = next
    key = nextKey
    update((draft) => {
      draft.revision++
    })
  }

  refresh()
  const stop = (options.schedule ?? everyPoll)(refresh)
  let releaseSlot: () => void
  try {
    releaseSlot = host.ui.slot({
      append: "sidebar.content",
      render: () => () => {
        void state.revision
        return render(modelsView(rows), panelTheme(host.theme))
      },
    })
  } catch (error) {
    stop()
    throw error
  }

  return () => {
    if (released) return
    released = true
    try {
      stop()
    } finally {
      releaseSlot()
    }
  }
}
