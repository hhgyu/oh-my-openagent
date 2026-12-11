import type { LoadOmoConfigOptions } from "@oh-my-opencode/omo-config-core"
import type { RosterRow } from "../../features/tui-sidebar/state-types"
import { resolveAgentApplications } from "../agents/applications"
import { loadRuntimeConfig, type RuntimeConfigSnapshot } from "../config/runtime"
import { declaredCategoryModels } from "../memory/facts-model"

function modelLabel(model: string): string {
  const slash = model.lastIndexOf("/")
  return slash < 0 || slash === model.length - 1 ? model : model.slice(slash + 1)
}

function agentRows({ agents }: RuntimeConfigSnapshot): RosterRow[] {
  // Agent registration reports invalid overrides; the roster only mirrors what it applies.
  return resolveAgentApplications(agents, () => undefined).flatMap((application): RosterRow[] =>
    application.kind === "update" && application.model !== undefined
      ? [{ label: application.definition.id, model: application.model.id }]
      : [],
  )
}

function categoryRows({ config }: RuntimeConfigSnapshot): RosterRow[] {
  return Object.entries(config.categories ?? {}).flatMap(([name, category]): RosterRow[] => {
    if (category.disable === true) return []
    const model = declaredCategoryModels(category)[0]
    return model === undefined ? [] : [{ label: name, model: modelLabel(model) }]
  })
}

export function modelsRoster(snapshot: RuntimeConfigSnapshot): RosterRow[] {
  return [...agentRows(snapshot), ...categoryRows(snapshot)].sort((left, right) =>
    left.label.localeCompare(right.label),
  )
}

export function loadModelsRoster(directory: string, options: Omit<LoadOmoConfigOptions, "cwd"> = {}): RosterRow[] {
  return modelsRoster(loadRuntimeConfig({ ...options, cwd: directory }))
}
