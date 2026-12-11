import type { RosterRow, SidebarView } from "../../features/tui-sidebar/state-types"

export function modelsView(rows: readonly RosterRow[]): SidebarView {
  return {
    kind: "idle",
    roster: rows.length === 0 ? { kind: "empty" } : { kind: "rows", rows },
  }
}
