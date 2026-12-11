import { Model } from "@opencode/plugin"
import type { LoadOmoConfigOptions } from "@oh-my-opencode/omo-config-core"
import { resolveCategory } from "@oh-my-opencode/senpi-task/category-resolver"
import type { RosterRow } from "../../features/tui-sidebar/state-types"
import { resolveAgentApplications } from "../agents/applications"
import { loadRuntimeConfig, type RuntimeConfigSnapshot } from "../config/runtime"
import { declaredCategoryModels } from "../memory/facts-model"

type CatalogEntry = { readonly provider: string; readonly id: string }

function agentRows({ agents }: RuntimeConfigSnapshot): RosterRow[] {
  // Agent registration reports invalid overrides; the roster only mirrors what it applies.
  return resolveAgentApplications(agents, () => undefined).flatMap((application): RosterRow[] =>
    application.kind === "update" && application.model !== undefined
      ? [{ label: application.definition.id, model: application.model.id }]
      : [],
  )
}

// The host catalog only lists well-formed model references, so a malformed declared reference is never available.
function catalogEntry(reference: string): CatalogEntry[] {
  try {
    const parsed = Model.Ref.parse(reference)
    return [{ provider: parsed.providerID, id: parsed.id }]
  } catch {
    return []
  }
}

function categoryRows({ config }: RuntimeConfigSnapshot): RosterRow[] {
  return Object.entries(config.categories ?? {}).flatMap(([name, category]): RosterRow[] => {
    // V2 delegation resolves through resolveCategory against the host catalog; the roster offers it the
    // category's own declared models, so it shows the first configured model V2 can select.
    const catalog = declaredCategoryModels(category).flatMap(catalogEntry)
    const resolution = resolveCategory(name, config, {
      getAvailable: () => catalog,
      find: (provider, id) => catalog.find((entry) => entry.provider === provider && entry.id === id),
    })
    return resolution.kind === "resolved" ? [{ label: resolution.category, model: resolution.spec.model.id }] : []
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
