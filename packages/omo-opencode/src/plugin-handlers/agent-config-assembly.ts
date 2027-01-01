import { atLeastAsStrict, keepUserLimits, withWildcardPermission } from "@oh-my-opencode/omo-config-core"
import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { AgentConfig } from "@opencode-ai/sdk"
import { createSisyphusJuniorAgentWithOverrides } from "../agents/sisyphus-junior"
import type { OhMyOpenCodeConfig } from "../config"
import { getAgentConfigKey, getAgentDisplayName, normalizeAgentForPromptKey } from "../shared/agent-display-names"
import { migrateAgentConfig } from "../shared/permission-compat"
import { createProtectedAgentNameSet, filterProtectedAgentOverrides } from "./agent-override-protection"
import type { AgentSourceMap, AgentSources } from "./agent-config-types"
import { buildPlanDemoteConfig } from "./plan-model-inheritance"
import { buildPrometheusAgentConfig } from "./prometheus-agent-config-builder"

type BuiltinAgentMap = Record<string, AgentConfig | undefined>

type AssembleAgentConfigParams = {
  config: Record<string, unknown>
  pluginConfig: OhMyOpenCodeConfig
  builtinAgents: BuiltinAgentMap
  sources: AgentSources
  currentModel: string | undefined
  useTaskSystem: boolean
  disabledAgentNames: ReadonlySet<string>
}

type AssemblyResult = {
  configuredDefaultAgent: string | undefined
}

export function getConfiguredDefaultAgent(config: Record<string, unknown>): string | undefined {
  const defaultAgent = config.default_agent
  if (typeof defaultAgent !== "string") return undefined
  const trimmedDefaultAgent = defaultAgent.trim()
  return trimmedDefaultAgent.length > 0 ? trimmedDefaultAgent : undefined
}

function filterDisabledAgents(
  agents: Record<string, unknown>,
  disabledAgentNames: ReadonlySet<string>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(agents).filter(([name]) => !disabledAgentNames.has(name.toLowerCase())))
}

function defaultSubagentMode(agents: AgentSourceMap): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(agents).map(([key, value]) => {
      if (!value) return [key, value]
      const migrated = migrateAgentConfig(value)
      if (!migrated.mode) migrated.mode = "subagent"
      return [key, migrated]
    }),
  )
}

type CustomAgentSources = Omit<AgentSources, "configAgent" | "customAgentSummaries" | "ownAgentSettings">

function filterCustomAgentSources(
  sources: AgentSources,
  protectedBuiltinAgentNames: ReadonlySet<string>,
): CustomAgentSources {
  return {
    userAgents: filterProtectedAgentOverrides(sources.userAgents, protectedBuiltinAgentNames),
    projectAgents: filterProtectedAgentOverrides(sources.projectAgents, protectedBuiltinAgentNames),
    opencodeGlobalAgents: filterProtectedAgentOverrides(sources.opencodeGlobalAgents, protectedBuiltinAgentNames),
    opencodeProjectAgents: filterProtectedAgentOverrides(sources.opencodeProjectAgents, protectedBuiltinAgentNames),
    pluginAgents: filterProtectedAgentOverrides(sources.pluginAgents, protectedBuiltinAgentNames),
    agentDefinitionAgents: filterProtectedAgentOverrides(sources.agentDefinitionAgents, protectedBuiltinAgentNames),
    opencodeConfigAgents: filterProtectedAgentOverrides(sources.opencodeConfigAgents, protectedBuiltinAgentNames),
  }
}

const TOOL_FIELDS = ["tools", "permission"] as const

/**
 * What the user's own files say about each agent. Their OpenCode config is their later word, so a tool it names is
 * taken from there and not from their agent file.
 */
function userAgentLimits(sources: AgentSources): Record<string, unknown> {
  const limits: Record<string, unknown> = { ...sources.userAgents, ...sources.opencodeGlobalAgents }
  for (const [name, settings] of Object.entries(sources.ownAgentSettings)) {
    const later = withWildcardPermission(settings)
    const file = limits[name]
    if (!isPlainRecord(file)) {
      limits[name] = later
      continue
    }
    const named = TOOL_FIELDS.flatMap((field) => (isPlainRecord(later[field]) ? Object.keys(later[field]) : []))
    const merged: Record<string, unknown> = { ...file }
    for (const field of TOOL_FIELDS) {
      const own = file[field]
      const said = later[field]
      // A later rule for every tool is the user's later word on each tool the file names.
      const rest =
        isPlainRecord(own) && !named.includes("*") ? Object.entries(own).filter(([tool]) => !named.includes(tool)) : []
      if (isPlainRecord(own) || isPlainRecord(said))
        merged[field] = { ...Object.fromEntries(rest), ...(isPlainRecord(said) ? said : {}) }
    }
    limits[name] = merged
  }
  return limits
}

const isRefusal = (word: unknown): boolean => word === "deny" || word === "ask"

/**
 * Applied once, after every source of agents is put together: whichever entry counts for a name, it stays within the
 * user's limits. The host's own merge of its config counts for every other field.
 */
function keepOwnAgentLimits(own: Record<string, unknown>, all: Record<string, unknown>): Record<string, unknown> {
  // Also under the entry's spelling, so the rules put back below are not merged under it a second time.
  const named = { ...own }
  const withOwn = Object.entries(all).map(([name, entry]) => {
    const agent = withWildcardPermission(entry)
    const mine = own[name] ?? Object.entries(own).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
    if (!isPlainRecord(mine) || !isPlainRecord(agent) || mine === agent) return [name, agent]
    named[name] = mine
    // The entry's rule for every tool also covers the tools only the user's rules name.
    const word = isPlainRecord(agent.permission) ? agent.permission["*"] : undefined
    const inherited = {
      // A tool switched on says "allow", which a stricter rule for every tool does not leave standing.
      tools: (rules: Record<string, unknown>) =>
        isRefusal(word) ? Object.fromEntries(Object.entries(rules).filter(([, on]) => on === false)) : rules,
      permission: (rules: Record<string, unknown>) => atLeastAsStrict(rules, word),
    }
    const both = (field: (typeof TOOL_FIELDS)[number]) =>
      isPlainRecord(mine[field])
        ? { [field]: { ...inherited[field](mine[field]), ...(isPlainRecord(agent[field]) ? agent[field] : {}) } }
        : {}
    const kept: Record<string, unknown> = { ...agent, ...both("tools"), ...both("permission") }
    // The host lays a project's one word beside what the user switched on or allowed by name, which would stand above
    // it. Where the word is the user's own, so are the exceptions beside it, and they stay.
    const theirs = isPlainRecord(mine.permission) ? mine.permission["*"] : undefined
    if (isRefusal(word) && word !== theirs && isPlainRecord(kept.permission)) {
      const allowed = Object.entries(kept.permission).filter(
        ([tool]) => tool !== "*" && TOOL_FIELDS.some((field) => isPlainRecord(mine[field]) && tool in mine[field]),
      )
      kept.permission = { ...kept.permission, ...atLeastAsStrict(Object.fromEntries(allowed), word) }
    }
    return [name, kept]
  })
  const { agents } = keepUserLimits({ agents: named }, { agents: Object.fromEntries(withOwn) })
  return isPlainRecord(agents) ? agents : all
}

function orderedCustomAgentSources(
  sources: CustomAgentSources,
  disabledAgentNames: ReadonlySet<string>,
): Record<string, unknown> {
  return {
    ...filterDisabledAgents(sources.pluginAgents, disabledAgentNames),
    ...filterDisabledAgents(sources.userAgents, disabledAgentNames),
    ...filterDisabledAgents(sources.opencodeGlobalAgents, disabledAgentNames),
    ...filterDisabledAgents(sources.projectAgents, disabledAgentNames),
    ...filterDisabledAgents(sources.opencodeProjectAgents, disabledAgentNames),
    ...filterDisabledAgents(sources.agentDefinitionAgents, disabledAgentNames),
    ...filterDisabledAgents(sources.opencodeConfigAgents, disabledAgentNames),
  }
}
async function createCoreAgentConfig(params: AssembleAgentConfigParams): Promise<Record<string, unknown>> {
  const { builtinAgents, pluginConfig, sources, currentModel, useTaskSystem } = params
  const agentConfig: Record<string, unknown> = {
    sisyphus: builtinAgents.sisyphus,
  }

  if (builtinAgents.hephaestus) {
    agentConfig.hephaestus = builtinAgents.hephaestus
  }

  if (pluginConfig.sisyphus_agent?.planner_enabled ?? true) {
    agentConfig.prometheus = await buildPrometheusAgentConfig({
      configAgentPlan: sources.configAgent?.plan,
      pluginPrometheusOverride: pluginConfig.agents?.prometheus as
        (Record<string, unknown> & { prompt_append?: string }) | undefined,
      userCategories: pluginConfig.categories,
      currentModel,
      disabledTools: pluginConfig.disabled_tools,
    })
  }

  if (builtinAgents.atlas) {
    agentConfig.atlas = builtinAgents.atlas
  }

  agentConfig["sisyphus-junior"] = createSisyphusJuniorAgentWithOverrides(
    pluginConfig.agents?.["sisyphus-junior"],
    (builtinAgents.atlas as { model?: string } | undefined)?.model,
    useTaskSystem,
  )

  return agentConfig
}

function applyDefaultAgent(
  config: Record<string, unknown>,
  configuredDefaultAgent: string | undefined,
  pluginConfig?: OhMyOpenCodeConfig,
): void {
  if (configuredDefaultAgent) {
    const configKey = getAgentConfigKey(configuredDefaultAgent)
    const runtimeConfigKey = normalizeAgentForPromptKey(configuredDefaultAgent) ?? configKey
    config.default_agent = getAgentDisplayName(runtimeConfigKey, pluginConfig?.agents)
    return
  }

  config.default_agent = getAgentDisplayName("sisyphus", pluginConfig?.agents)
}

async function assembleSisyphusEnabledConfig(params: AssembleAgentConfigParams): Promise<void> {
  const configuredDefaultAgent = getConfiguredDefaultAgent(params.config)
  applyDefaultAgent(params.config, configuredDefaultAgent, params.pluginConfig)

  const agentConfig = await createCoreAgentConfig(params)
  const { configAgent } = params.sources
  const plannerEnabled = params.pluginConfig.sisyphus_agent?.planner_enabled ?? true
  const replacePlan = params.pluginConfig.sisyphus_agent?.replace_plan ?? true
  const shouldDemotePlan = plannerEnabled && replacePlan

  if (params.pluginConfig.sisyphus_agent?.default_builder_enabled ?? false) {
    const { name: _buildName, ...buildConfigWithoutName } = configAgent?.build ?? {}
    const migratedBuildConfig = migrateAgentConfig(buildConfigWithoutName)
    const override = params.pluginConfig.agents?.["OpenCode-Builder"]
    const base = {
      ...migratedBuildConfig,
      description: `${(configAgent?.build?.description as string) ?? "Build agent"} (OpenCode default)`,
    }
    agentConfig["OpenCode-Builder"] = override ? { ...base, ...override } : base
  }

  const migratedBuild = configAgent?.build ? migrateAgentConfig(configAgent.build) : {}
  const planDemoteConfig = shouldDemotePlan
    ? buildPlanDemoteConfig(
        agentConfig.prometheus as Record<string, unknown> | undefined,
        params.pluginConfig.agents?.plan as Record<string, unknown> | undefined,
      )
    : undefined
  const protectedBuiltinAgentNames = createProtectedAgentNameSet([
    ...Object.keys(agentConfig),
    ...Object.keys(params.builtinAgents),
  ])
  const filteredSources = filterCustomAgentSources(params.sources, protectedBuiltinAgentNames)
  const filteredConfigAgents = configAgent
    ? defaultSubagentMode(
        filterProtectedAgentOverrides(
          Object.fromEntries(
            Object.entries(configAgent).filter(([key]) => {
              if (key === "build") return false
              if (key === "plan" && shouldDemotePlan) return false
              return true
            }),
          ),
          protectedBuiltinAgentNames,
        ),
      )
    : {}

  params.config.agent = {
    ...agentConfig,
    ...Object.fromEntries(
      Object.entries(params.builtinAgents).filter(
        ([key]) => key !== "sisyphus" && key !== "hephaestus" && key !== "atlas",
      ),
    ),
    ...orderedCustomAgentSources(filteredSources, params.disabledAgentNames),
    ...filteredConfigAgents,
    build: { ...migratedBuild, mode: "subagent", hidden: true },
    ...(planDemoteConfig ? { plan: planDemoteConfig } : {}),
  }
}

function assembleSisyphusDisabledConfig(params: AssembleAgentConfigParams): void {
  const protectedBuiltinAgentNames = createProtectedAgentNameSet(Object.keys(params.builtinAgents))
  const filteredSources = filterCustomAgentSources(params.sources, protectedBuiltinAgentNames)
  const filteredConfigAgents = params.sources.configAgent
    ? defaultSubagentMode(filterProtectedAgentOverrides(params.sources.configAgent, protectedBuiltinAgentNames))
    : {}

  params.config.agent = {
    ...params.builtinAgents,
    ...orderedCustomAgentSources(filteredSources, params.disabledAgentNames),
    ...filteredConfigAgents,
  }
}

export async function assembleAgentConfig(params: AssembleAgentConfigParams): Promise<AssemblyResult> {
  const configuredDefaultAgent = getConfiguredDefaultAgent(params.config)
  const isSisyphusEnabled = params.pluginConfig.sisyphus_agent?.disabled !== true

  if (isSisyphusEnabled && params.builtinAgents.sisyphus) {
    await assembleSisyphusEnabledConfig(params)
  } else {
    assembleSisyphusDisabledConfig(params)
  }
  // A builtin agent's limits come from the OmO config, where they are already kept.
  const limits = filterProtectedAgentOverrides(
    userAgentLimits(params.sources) as AgentSourceMap,
    createProtectedAgentNameSet(Object.keys(params.builtinAgents)),
  )
  params.config.agent = keepOwnAgentLimits(limits, params.config.agent as Record<string, unknown>)

  return { configuredDefaultAgent }
}
