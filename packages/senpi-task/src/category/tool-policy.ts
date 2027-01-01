import type { AgentToolPolicy } from "../agents/agent-tool-policy"

// The engine gives a GPT child `apply_patch` in place of `edit` and `write`, and it writes files, so a
// category that switches either of them off has to deny it too.
const PATCHED_TOOLS: readonly string[] = ["edit", "write"]
const PATCH_TOOL = "apply_patch"

/** The policy a category's `tools` record puts on its child: every tool switched off is denied. */
export function categoryToolPolicy(
  tools: Readonly<Record<string, boolean>> | undefined,
): Pick<AgentToolPolicy, "toolDenylist"> {
  const switchedOff = Object.entries(tools ?? {}).flatMap(([name, enabled]) => (enabled ? [] : [name]))
  const toolDenylist = switchedOff.some((name) => PATCHED_TOOLS.includes(name))
    ? [...new Set([...switchedOff, PATCH_TOOL])]
    : switchedOff
  return toolDenylist.length > 0 ? { toolDenylist } : {}
}
