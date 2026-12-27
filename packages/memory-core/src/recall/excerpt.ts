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

  const lowered = normalized.toLowerCase()
  for (const candidates of [terms, ...fallbackTerms]) {
    const needles = [...new Set(candidates.map(normalizeText))].filter(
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

  // Every occurrence in body order, keeping those that fit one window together.
  const held: { readonly needle: string; readonly at: number }[] = []
  const counts = new Map<string, number>()
  let oldest = 0
  while (most < needles.length) {
    let next: (typeof cursors)[number] | undefined
    for (const cursor of cursors) {
      if (cursor.at >= 0 && (next === undefined || cursor.at < next.at)) next = cursor
    }
    if (next === undefined) break
    held.push({ needle: next.needle, at: next.at })
    counts.set(next.needle, (counts.get(next.needle) ?? 0) + 1)
    const end = next.at + next.needle.length
    for (let left = held[oldest]; left !== undefined && end - left.at > EXCERPT_CHARS; left = held[++oldest]) {
      const count = (counts.get(left.needle) ?? 0) - 1
      if (count > 0) counts.set(left.needle, count)
      else counts.delete(left.needle)
    }
    next.at = lowered.indexOf(next.needle, next.at + 1)

    const start = held[oldest]?.at
    if (start === undefined || counts.size <= most) continue
    most = counts.size
    const spanEnd = Math.max(...held.slice(oldest).map((match) => match.at + match.needle.length))
    best = windowAround(normalized, start, spanEnd - start)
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
