export const TOOL_ARGS_TRUNCATE_LIMIT = 300
/**
 * Tool results are the dominant term in transcript growth: a single `read` of a large file used
 * to enter the journal verbatim and then replay in every reflection payload. Capture keeps a
 * head+tail window so both the invocation shape and the outcome survive.
 */
export const TOOL_RESULT_TRUNCATE_LIMIT = 4096
export const REDACTED_REASONING_TEXT = "[REDACTED REASONING]"

export type TextTranscriptEntry = {
  readonly kind: "user" | "assistant" | "reasoning" | "error"
  readonly text: string
  readonly captured_at: string
  readonly source_line_id: string
  readonly source_message_id: string
}

export type ToolCallTranscriptEntry = {
  readonly kind: "tool_call"
  readonly name?: string
  readonly argsText?: string
  readonly resultText?: string
  readonly resultOk?: boolean
  readonly captured_at: string
  readonly source_line_id: string
  readonly source_message_id: string
}

export type TranscriptEntry = TextTranscriptEntry | ToolCallTranscriptEntry

export type ProjectedToolCall = {
  readonly callId: string
  readonly name?: string
  readonly argsText?: string
  readonly resultText?: string
  readonly resultOk?: boolean
}

export type ProjectedReasoning = string | { readonly redacted: true }

export type TranscriptProjection =
  | { readonly kind: "user"; readonly messageId: string; readonly text: string }
  | { readonly kind: "error"; readonly messageId: string; readonly text: string }
  | {
      readonly kind: "assistant"
      readonly messageId: string
      readonly textBlocks?: readonly string[]
      readonly reasoningBlocks?: readonly ProjectedReasoning[]
      readonly toolCalls?: readonly ProjectedToolCall[]
    }

function textRow(
  kind: TextTranscriptEntry["kind"],
  text: string,
  capturedAt: string,
  sourceLineId: string,
  sourceMessageId: string,
): TextTranscriptEntry {
  return {
    kind,
    text,
    captured_at: capturedAt,
    source_line_id: sourceLineId,
    source_message_id: sourceMessageId,
  }
}

export function truncateToolResult(text: string, limit = TOOL_RESULT_TRUNCATE_LIMIT): string {
  if (text.length <= limit) return text
  const dropped = text.length - limit
  const split = dropped + Math.ceil((limit * 3) / 4)
  let tail = split
  // The retained tail must distinguish an escaped quote from a closing one.
  // Move both ends of the gap together so the capture budget stays fixed.
  while (tail > dropped && /\\(?:u[\da-f]{0,3})?$/i.test(text.substring(tail - 5, tail))) tail--
  // If moving left would erase the head, move right past the run instead.
  if (tail === dropped) {
    tail = split
    while (text[tail] === "\\") tail++
  }
  return `${text.slice(0, tail - dropped)}\n…[truncated ${dropped} chars]…\n${text.slice(tail)}`
}

export function projectTranscriptEntries(message: TranscriptProjection, capturedAt: string): TranscriptEntry[] {
  if (message.kind === "user" || message.kind === "error") {
    // An image-only user message is still a user turn: it is kept as an empty, non-canonical row so consent binding
    // (#10488) sees that it broke the adjacency between a proposal and the next reply. An empty error is dropped.
    if (message.kind === "error" && message.text.trim().length === 0) return []
    return [textRow(message.kind, message.text, capturedAt, `${message.messageId}:${message.kind}`, message.messageId)]
  }

  const entries: TranscriptEntry[] = []
  const assistantText = (message.textBlocks ?? []).filter((text) => text.trim().length > 0).join("\n")
  if (assistantText.length > 0) {
    entries.push(textRow("assistant", assistantText, capturedAt, `${message.messageId}:assistant`, message.messageId))
  }

  for (const [index, reasoning] of (message.reasoningBlocks ?? []).entries()) {
    const text = typeof reasoning === "string" ? reasoning : REDACTED_REASONING_TEXT
    if (text.trim().length === 0) continue
    entries.push(textRow("reasoning", text, capturedAt, `${message.messageId}:reasoning:${index}`, message.messageId))
  }

  for (const toolCall of message.toolCalls ?? []) {
    entries.push({
      kind: "tool_call",
      name: toolCall.name,
      argsText: toolCall.argsText?.slice(0, TOOL_ARGS_TRUNCATE_LIMIT),
      resultText: toolCall.resultText === undefined ? undefined : truncateToolResult(toolCall.resultText),
      resultOk: toolCall.resultOk,
      captured_at: capturedAt,
      source_line_id: `${message.messageId}:tool:${toolCall.callId}`,
      source_message_id: message.messageId,
    })
  }
  return entries
}
