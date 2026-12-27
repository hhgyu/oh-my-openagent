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

  const folded = fold(normalized)
  for (const candidates of [terms, ...fallbackTerms]) {
    const needles = [...new Set(candidates.map((term) => fold(normalizeText(term)).text))].filter(
      (needle) => needle !== "" && folded.text.includes(needle),
    )
    if (needles.length > 0) return cut(normalized, matchingWindow(normalized, folded, needles))
  }
  return cut(normalized, windowAround(normalized, 0, 0))
}

interface Folded {
  readonly text: string
  /** The offset in the unfolded text of an offset in `text`. */
  readonly source: (at: number) => number
}

/** Lower-cases and drops the dot of a dotted i, however it was written, so both sides compare alike. */
function fold(value: string): Folded {
  const dropped: number[] = []
  // U+0130 grows when lower-cased, so it is replaced first; only a written-out dot moves offsets.
  const text = value
    .replaceAll("\u0130", "i")
    .toLowerCase()
    .replace(/i\u0307/g, (_match, offset: number) => {
      dropped.push(offset - dropped.length)
      return "i"
    })
  return { text, source: (at) => at + countBelow(dropped, at) }
}

function countBelow(positions: readonly number[], at: number): number {
  let low = 0
  let high = positions.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if ((positions[middle] as number) < at) low = middle + 1
    else high = middle
  }
  return low
}

/** The window around the first match, or around the first passage that holds more of the terms than it. */
function matchingWindow(normalized: string, folded: Folded, needles: readonly string[]): Span {
  const { text: lowered, source } = folded
  const cursors = needles.map((needle) => ({ needle, at: lowered.indexOf(needle) }))
  const first = cursors.reduce((earliest, cursor) => (cursor.at < earliest.at ? cursor : earliest))
  const firstStart = source(first.at)
  const firstWindow = windowAround(normalized, firstStart, source(first.at + first.needle.length) - firstStart)
  const shown = fold(normalized.slice(firstWindow.start, firstWindow.end)).text
  let most = needles.filter((needle) => shown.includes(needle)).length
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
    const end = source(next.at + next.needle.length)
    latest.set(next.needle, source(next.at))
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
