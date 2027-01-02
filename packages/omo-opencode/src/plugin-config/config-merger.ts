import type { OhMyOpenCodeConfig } from "../config"
import { deepMerge, mergeUniqueStrings, mergeUniqueStringsCaseInsensitive } from "@oh-my-opencode/utils"

/**
 * Sections merge key by key, so a file that tunes one setting keeps the others. Disabled lists add up, and a `skills`
 * block replaces the earlier one: its relative sources belong to the file that wrote them.
 */
export function mergeConfigs<T extends Partial<OhMyOpenCodeConfig>>(base: T, override: Partial<OhMyOpenCodeConfig>): T {
  return {
    ...deepMerge<Record<string, unknown>>(base, override),
    ...(override.skills === undefined ? {} : { skills: override.skills }),
    agent_definitions: mergeUniqueStrings(base.agent_definitions, override.agent_definitions),
    disabled_agents: mergeUniqueStrings(base.disabled_agents, override.disabled_agents),
    disabled_mcps: mergeUniqueStrings(base.disabled_mcps, override.disabled_mcps),
    disabled_hooks: mergeUniqueStrings(base.disabled_hooks, override.disabled_hooks),
    disabled_commands: mergeUniqueStrings(base.disabled_commands, override.disabled_commands),
    disabled_skills: mergeUniqueStrings(base.disabled_skills, override.disabled_skills),
    disabled_tools: mergeUniqueStrings(base.disabled_tools, override.disabled_tools),
    disabled_providers: mergeUniqueStringsCaseInsensitive(base.disabled_providers, override.disabled_providers),
    mcp_env_allowlist: override.mcp_env_allowlist ?? base.mcp_env_allowlist,
  } as T
}
