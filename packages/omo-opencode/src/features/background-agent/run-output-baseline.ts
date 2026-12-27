/** Identifies the prompt of a resume, so its output can be told from other turns of the same session. */
export type RunOutputBaseline = { readonly sessionID: string; readonly promptTag: string }

type HistoryMessage = {
  info?: { id?: string; role?: string; parentID?: string }
  parts?: ReadonlyArray<{ metadata?: Record<string, unknown> }>
}

const RUN_PROMPT_TAG_KEY = "omoResumeRun"

/** The host stores part metadata with the prompt and never sends a user part's metadata to the model. */
export function runPromptMetadata(baseline: RunOutputBaseline): Record<string, string> {
  return { [RUN_PROMPT_TAG_KEY]: baseline.promptTag }
}

/** The run's own prompt and what followed it, without answers to prompts recorded before it. */
export function messagesOfRun<T extends HistoryMessage>(history: readonly T[], baseline: RunOutputBaseline): T[] {
  const start = history.findIndex(
    (message) =>
      message.info?.role === "user" &&
      message.parts?.some((part) => part.metadata?.[RUN_PROMPT_TAG_KEY] === baseline.promptTag),
  )
  if (start === -1) return []
  const run = history.slice(start)
  const promptIds = new Set(run.flatMap((message) => (message.info?.role === "user" ? (message.info.id ?? []) : [])))
  return run.filter((message) => message.info?.role !== "assistant" || promptIds.has(message.info.parentID ?? ""))
}
