import { messagesInDirectory, normalizeSDKResponse } from "../../shared"
import type { OpencodeClient } from "./constants"

/** Message ids the session held when a resume was admitted; unset until that read finished. */
export type RunOutputBaseline = { messageIds?: ReadonlySet<string> }

type HistoryMessage = { info?: { id?: string; role?: string } }

export async function readRunOutputBaseline(
  client: OpencodeClient,
  sessionID: string,
  directory: string,
): Promise<ReadonlySet<string>> {
  const response = await messagesInDirectory(client, { path: { id: sessionID } }, directory)
  const history = normalizeSDKResponse(response, [] as HistoryMessage[], { preferResponseOnMissingData: true })
  if (!Array.isArray(history)) throw new Error(`Cannot read the history of session ${sessionID} to resume it`)
  return new Set(history.flatMap((message) => message.info?.id ?? []))
}

/** Output counts only after the run's own prompt, so a turn still finishing when it was queued does not. */
export function messagesOfRun<T extends HistoryMessage>(history: readonly T[], baseline: RunOutputBaseline): T[] {
  const { messageIds } = baseline
  if (!messageIds) return []
  const prompt = history.findIndex((message) => message.info?.role === "user" && !messageIds.has(message.info.id ?? ""))
  return prompt === -1 ? [] : history.slice(prompt + 1)
}
