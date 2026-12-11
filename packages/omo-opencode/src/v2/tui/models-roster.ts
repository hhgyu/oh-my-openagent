import type { LoadOmoConfigOptions } from "@oh-my-opencode/omo-config-core"
import type { RosterRow } from "../../features/tui-sidebar/state-types"
import { AGENT_DEFINITIONS } from "../agents/definitions"
import { agentOverrideSchema, overrideModel } from "../config/agent-overrides"
import { loadRuntimeConfig, type RuntimeConfigSnapshot } from "../config/runtime"
import { declaredCategoryModels } from "../memory/facts-model"

function modelLabel(model: string): string {
  const slash = model.lastIndexOf("/")
  return slash < 0 || slash === model.length - 1 ? model : model.slice(slash + 1)
}

function agentRows({ agents }: RuntimeConfigSnapshot): RosterRow[] {
  const disabled = new Set(agents.disabled_agents)
  return AGENT_DEFINITIONS.flatMap(({ id }): RosterRow[] => {
    const input = { ...agents.nativeAgents?.[id], ...agents.agents[id] }
    const parsed = agentOverrideSchema.safeParse(input)
    if (disabled.has(id) || !parsed.success || parsed.data.disable === true) return []
    const model = overrideModel(parsed.data)
    return model?.includes("/") ? [{ label: id, model: modelLabel(model) }] : []
  })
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
