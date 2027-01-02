/**
 * The curated read-only agents' restricted gh/curl tool, as their model sees it. It must not take
 * the name of an engine or provider built-in (`bash`, `read`, `grep`, `find`, `glob`, `ls`, ...):
 * the engine's Claude subscription and Cursor adapters serve a tool so named as the provider's own
 * built-in, under that built-in's schema, and this tool's `{ program, args }` never arrives (#18356).
 */
export const CURATED_READONLY_TOOL_NAME = "gh_curl"

// Older settings and task records call the curated tool `bash`, which is now reserved for the engine's shell.
export const ENGINE_SHELL_TOOL_NAME = "bash"

/** Whether a curated agent's tool list names `tool`, by its own name or by the restricted tool's old one. */
export function namesCuratedTool(list: readonly string[], tool: string): boolean {
  return list.includes(tool) || (tool === CURATED_READONLY_TOOL_NAME && list.includes(ENGINE_SHELL_TOOL_NAME))
}
