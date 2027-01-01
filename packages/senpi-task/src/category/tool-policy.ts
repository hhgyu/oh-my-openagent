import type { AgentToolPolicy } from "../agents/agent-tool-policy"

/** The policy a category's `tools` record puts on its child: every tool switched off is denied. */
export function categoryToolPolicy(
  tools: Readonly<Record<string, boolean>> | undefined,
): Pick<AgentToolPolicy, "toolDenylist"> {
  const toolDenylist = Object.entries(tools ?? {}).flatMap(([name, enabled]) => (enabled ? [] : [name]))
  return toolDenylist.length > 0 ? { toolDenylist } : {}
}
