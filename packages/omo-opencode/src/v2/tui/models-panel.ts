import type { Context } from "@opencode/plugin/tui/context"
import { createElement } from "@opentui/solid"
import { POLL_INTERVAL_MS } from "../../features/tui-sidebar/constants"
import { buildViewNodes } from "../../features/tui-sidebar/render-view"
import { resolveRoster } from "../../features/tui-sidebar/roster-resolver"
import type { RosterRow, SidebarView } from "../../features/tui-sidebar/state-types"
import { materialize, panelTheme, type PanelTheme } from "./panel-runtime"

export type ModelsPanelOptions = {
  readonly load?: (directory: string) => readonly RosterRow[]
  readonly refreshMs?: number
  readonly theme?: PanelTheme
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

export function registerModelsPanel(context: Context, options: ModelsPanelOptions = {}): () => void {
  const directory = context.location?.directory ?? process.cwd()
  const load = options.load ?? resolveRoster
  const refreshMs = options.refreshMs ?? POLL_INTERVAL_MS
  const render =
    options.render ??
    ((view: SidebarView, theme: PanelTheme) => {
      const [root] = buildViewNodes(view, theme)
      return root === undefined ? createElement("box") : materialize(root)
    })
  const [state, update] = context.storage.memory("omo.models.panel", { initial: { revision: 0 } })

  let rows: readonly RosterRow[] = []
  let key = ""
  let released = false

  const refresh = (): void => {
    if (released) return
    let next: readonly RosterRow[]
    try {
      next = load(directory)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return
    }
    const nextKey = rowsKey(next)
    if (nextKey === key) return
    rows = next
    key = nextKey
    update((draft) => {
      draft.revision++
    })
  }

  refresh()
  const timer = setInterval(refresh, refreshMs)
  let releaseSlot: (() => void) | undefined
  try {
    releaseSlot = context.ui.slot({
      append: "sidebar.content",
      render: () => () => {
        void state.revision
        return render(modelsView(rows), options.theme ?? panelTheme(context))
      },
    })
  } catch (error) {
    clearInterval(timer)
    throw error
  }

  return () => {
    if (released) return
    released = true
    clearInterval(timer)
    releaseSlot?.()
  }
}
