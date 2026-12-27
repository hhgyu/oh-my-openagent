// Recall excerpts: the body window a candidate shows. Building one collapses the whole body's
// whitespace, so selection builds them only for the candidates it returns.

import { normalizeText } from "../search"

/** Excerpt window length. Internal, deliberately not a config knob. */
const EXCERPT_CHARS = 200

interface Span {
  readonly start: number
  readonly end: number
}

/**
 * Excerpt is a body region centered on the first query-term match, or the body
 * head when no query term matches the body. A later region replaces it only when it
 * holds more distinct matching terms. Each list of fallback terms is searched
 * only when no earlier list matches. Whitespace is collapsed to single spaces and the
 * result never exceeds EXCERPT_CHARS.
 */
export function buildExcerpt(
  body: string,
  terms: readonly string[],
  ...fallbackTerms: readonly (readonly string[])[]
): string {
  const normalized = body.replace(/\s+/g, " ").trim()
  if (normalized === "") return ""

  // U+0130 is the one character that grows when lower-cased; folding it keeps offsets valid in both.
  const lowered = normalized.replaceAll("\u0130", "i").toLowerCase()
  for (const candidates of [terms, ...fallbackTerms]) {
    const needles = [...new Set(candidates.map((term) => normalizeText(term).replaceAll("i\u0307", "i")))].filter(
      (needle) => needle !== "" && lowered.includes(needle),
    )
    if (needles.length > 0) return cut(normalized, matchingWindow(normalized, lowered, needles))
  }
  return cut(normalized, windowAround(normalized, 0, 0))
}

/** The window around the first match, or around the first passage that holds more of the terms than it. */
function matchingWindow(normalized: string, lowered: string, needles: readonly string[]): Span {
  const cursors = needles.map((needle) => ({ needle, at: lowered.indexOf(needle) }))
  const first = cursors.reduce((earliest, cursor) => (cursor.at < earliest.at ? cursor : earliest))
  const firstWindow = windowAround(normalized, first.at, first.needle.length)
  let most = needles.filter((needle) => {
    const at = lowered.indexOf(needle, firstWindow.start)
    return at >= 0 && at + needle.length <= firstWindow.end
  }).length
  let best: Span | undefined

  // Occurrences in the order they end, so a match nested in a longer one is seen before the longer
  // one moves the window past the terms in front of it.
  const latest = new Map<string, number>()
  while (most < needles.length) {
    let next: (typeof cursors)[number] | undefined
    for (const cursor of cursors) {
      if (cursor.at >= 0 && (next === undefined || cursor.at + cursor.needle.length < next.at + next.needle.length)) {
        next = cursor
      }
    }
    if (next === undefined) break
    const end = next.at + next.needle.length
    latest.set(next.needle, next.at)
    next.at = lowered.indexOf(next.needle, next.at + 1)

    const starts = [...latest.values()].filter((start) => end - start <= EXCERPT_CHARS)
    if (starts.length <= most) continue
    most = starts.length
    const start = Math.min(...starts)
    best = windowAround(normalized, start, end - start)
  }
  return best ?? firstWindow
}

function windowAround(text: string, matchIndex: number, matchLength: number): Span {
  const centered = Math.max(0, matchIndex - Math.floor((EXCERPT_CHARS - matchLength) / 2))
  const end = Math.min(text.length, centered + EXCERPT_CHARS)
  return { start: Math.max(0, end - EXCERPT_CHARS), end }
}

/** The window's text, shrunk so that neither edge splits a UTF-16 surrogate pair. */
function cut(text: string, { start, end }: Span): string {
  const from = isLowSurrogate(text.charCodeAt(start)) ? start + 1 : start
  const to = isLowSurrogate(text.charCodeAt(end)) ? end - 1 : end
  return text.slice(from, to).trim()
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}
