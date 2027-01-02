import { withPatchToolDenied } from "@oh-my-opencode/utils"

import type { AgentToolPolicy } from "../agents/agent-tool-policy"

/** The policy a category's `tools` record puts on its child: every tool switched off is denied. */
export function categoryToolPolicy(
  tools: Readonly<Record<string, boolean>> | undefined,
): Pick<AgentToolPolicy, "toolDenylist"> {
  const switchedOff = Object.entries(tools ?? {}).flatMap(([name, enabled]) => (enabled ? [] : [name]))
  return switchedOff.length > 0 ? { toolDenylist: withPatchToolDenied(switchedOff) } : {}
}
