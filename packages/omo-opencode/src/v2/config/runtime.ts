import {
  collectDisabledSkills,
  loadOmoConfig,
  resolveLimitedOmoConfigView,
  resolveModelReferences,
  OmoConfigSchema,
  OmoModelCatalogSchema,
  isUnsafeObjectKey,
  type LoadOmoConfigOptions,
  type LoadOmoConfigResult,
  type OmoModelReferenceDiagnostic,
  type OmoConfigDiagnostic,
  type OmoConfig,
} from "@oh-my-opencode/omo-config-core"
import { z } from "zod"
import { agentOverrideSchema, type AgentOverride, type AgentsConfig } from "./agent-overrides"

export type RuntimeConfigSnapshot = {
  /** Entire canonical common config; no Native builtin profile selection is implied. */
  readonly config: OmoConfig
  /** OpenCode-only compatibility fields, kept separate from the strict common schema. */
  readonly agents: AgentsConfig
  readonly profile?: string
  readonly sources: LoadOmoConfigResult["sources"]
  readonly layers: LoadOmoConfigResult["layers"]
  readonly diagnostics: readonly (OmoConfigDiagnostic | OmoModelReferenceDiagnostic)[]
}

export function loadRuntimeConfig(options: LoadOmoConfigOptions = {}): RuntimeConfigSnapshot {
  const loaded = loadOmoConfig({ ...options, harness: "opencode" })
  const expanded = resolveModelReferences(loaded.config)
  const diagnostics: (OmoConfigDiagnostic | OmoModelReferenceDiagnostic)[] = [
    ...loaded.diagnostics,
    ...expanded.diagnostics,
  ]
  // The loader's sanitized layers retain intentionally open [opencode] fields.
  const { config: resolved, own } = resolveLimitedOmoConfigView({
    layers: loaded.layers,
    harness: "opencode",
    // The host reads an agent's `tools` as one permission rule per name, unlike the Native task view above.
    profile: loaded.profile,
  })
  const ownAgents = z.record(z.string(), z.unknown()).catch({}).parse(own.agents)
  const agents: Record<string, AgentOverride> = Object.create(null)
  if (typeof resolved.agents === "object" && resolved.agents !== null && !Array.isArray(resolved.agents)) {
    for (const [id, input] of Object.entries(resolved.agents)) {
      if (isUnsafeObjectKey(id)) continue
      const parsed = agentOverrideSchema.safeParse(input)
      if (parsed.success) {
        agents[id] = parsed.data
        continue
      }
      diagnostics.push({
        kind: "validation",
        path: `agents.${id}`,
        message: "Invalid OpenCode agent override",
        issuePaths: parsed.error.issues.map((issue) => issue.path.join(".")),
      })
      // A project's invalid value must not take the limits the user set for this agent with it.
      const mine = agentOverrideSchema.safeParse(Object.hasOwn(ownAgents, id) ? ownAgents[id] : undefined)
      if (mine.success) agents[id] = mine.data
    }
  }
  // Preserve the existing host view's model/variant precedence without feeding
  // displayName or permission arrays through the strict canonical agent schema.
  const catalog = OmoModelCatalogSchema.safeParse(resolved.models)
  const modelInput = OmoConfigSchema.parse({
    models: catalog.success ? catalog.data : loaded.config.models,
    agents: Object.fromEntries(
      Object.entries(agents).map(([id, agent]) => [
        id,
        {
          model: agent.model,
          models: agent.models,
          reasoning: agent.reasoning ?? agent.variant,
        },
      ]),
    ),
  })
  const hostModels = resolveModelReferences(modelInput)
  diagnostics.push(
    ...hostModels.diagnostics.filter(
      (diagnostic) =>
        !diagnostics.some(
          (existing) =>
            existing.kind === diagnostic.kind &&
            existing.path === diagnostic.path &&
            existing.message === diagnostic.message,
        ),
    ),
  )
  for (const [id, model] of Object.entries(hostModels.view.agents ?? {})) Object.assign(agents[id], model)
  const names = z.array(z.string()).catch([])
  // As in OpenCode 1, a project's list adds to the agents the user turned off.
  const disabledAgents = [...new Set([...names.parse(own.disabled_agents), ...names.parse(resolved.disabled_agents)])]
  const disabledSkills = collectDisabledSkills({
    layers: loaded.layers,
    harness: "opencode",
    ...(loaded.profile === undefined ? {} : { profile: loaded.profile }),
  })
  return {
    config: disabledSkills.length === 0 ? expanded.view : { ...expanded.view, disabled_skills: [...disabledSkills] },
    agents: { agents, disabled_agents: disabledAgents, nativeAgents: expanded.view.agents },
    ...(loaded.profile === undefined ? {} : { profile: loaded.profile }),
    sources: loaded.sources,
    layers: loaded.layers,
    diagnostics,
  }
}
