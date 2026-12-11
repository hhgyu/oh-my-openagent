import { Model } from "@opencode/plugin"
import { agentOverrideSchema, overrideModel, type AgentOverride, type AgentsConfig } from "../config/agent-overrides"
import { AGENT_DEFINITIONS, type AgentDefinition } from "./definitions"
import { nativeAgentIdentities } from "./native-identities"

export type AgentApplication =
  | { readonly kind: "remove"; readonly definition: AgentDefinition }
  | {
      readonly kind: "update"
      readonly definition: AgentDefinition
      readonly override: AgentOverride
      readonly model?: ReturnType<typeof Model.Ref.parse>
    }

/** What V2 agent registration applies for each curated role and native identity, in registration order. */
export function resolveAgentApplications(config: AgentsConfig, warn: (message: string) => void): AgentApplication[] {
  const disabled = new Set(config.disabled_agents)
  return [...AGENT_DEFINITIONS, ...nativeAgentIdentities(config)].map((definition): AgentApplication => {
    const input = { ...config.nativeAgents?.[definition.id], ...config.agents[definition.id] }
    if (disabled.has(definition.id) || input.disable === true) return { kind: "remove", definition }
    const converted = agentOverrideSchema.safeParse(input)
    if (!converted.success) {
      const fields = [
        ...new Set(converted.error.issues.map((issue) => `agents.${definition.id}.${issue.path.join(".")}`)),
      ]
      warn(
        `[oh-my-openagent/v2] Ignoring invalid agent override: ${fields.join(", ")}. Fix these fields and reload OmO.${definition.hidden ? " Identity skipped." : " Using stock defaults."}`,
      )
      if (definition.hidden) return { kind: "remove", definition }
    }
    const override = converted.success ? converted.data : {}
    const reference = overrideModel(override)
    if (reference === undefined) return { kind: "update", definition, override }
    try {
      return { kind: "update", definition, override, model: Model.Ref.parse(reference) }
    } catch {
      warn(
        `[oh-my-openagent/v2] Ignoring invalid model reference at agents.${definition.id}.${override.models?.[0] === undefined ? "model" : "models.0"}: expected provider/model.${definition.hidden ? " Identity skipped; fix the field and reload OmO." : ""}`,
      )
      return definition.hidden ? { kind: "remove", definition } : { kind: "update", definition, override }
    }
  })
}
