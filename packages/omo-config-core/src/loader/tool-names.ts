/** Names of one tool: a limit on any of them holds for the others. */
const SAME_TOOLS: readonly (readonly string[])[] = [
  // OpenCode asks one permission, `edit`, for all of these tools.
  ["edit", "write", "patch", "multiedit", "apply_patch"],
  // OpenCode 2 calls `bash` `shell`, and asks one permission, `subagent`, for every way to start an agent.
  ["bash", "shell"],
  ["task", "delegate_task", "agent", "subagent", "call_omo_agent"],
]

export const sameTool = (name: string): readonly string[] =>
  SAME_TOOLS.find((names) => names.includes(name.toLowerCase())) ?? [name]

export const isPattern = (name: string): boolean => /[*?]/.test(name)

/**
 * Whether what the user wrote, a name or a pattern, covers a tool. Case does not count: OpenCode matches its permissions
 * without it on Windows. The pattern's own characters are escaped by hand: `RegExp.escape` needs Node 24, the Codex
 * edition runs from 20.
 */
export const nameCovers = (own: string, name: string): boolean =>
  isPattern(own)
    ? new RegExp(
        `^${own
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replaceAll("*", ".*")
          .replaceAll("?", ".")}$`,
        "is",
      ).test(name)
    : own.toLowerCase() === name.toLowerCase()
