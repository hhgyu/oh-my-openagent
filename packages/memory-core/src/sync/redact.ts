import { REFERENCE_WITH_LITERAL } from "../credential-reference"

/**
 * Secret-like material scanner and redactor for the memory boundary.
 *
 * One exported scanner with span reporting, shared by every surface that must
 * refuse or mask secret-like text: the sync mirror, the compiled projection,
 * recall hints, command output, and the commit gates. Matching runs on a
 * normalised shadow of the input (format characters and zero-width codepoints
 * stripped, non-breaking spaces folded) so split or visually obfuscated
 * credentials cannot evade it, and spans map back to the original string so
 * masking rewrites the original bytes. The matched text is never logged or
 * returned - only the pattern class and the span.
 */

const MASK = "***"

export type SecretPatternClass =
  | "aws_access_key"
  | "credential_assignment"
  | "authorization_header"
  | "openai_key"
  | "vendor_token"
  | "pem_block"
  | "split_credential_assignment"

export interface SecretMatch {
  readonly class: SecretPatternClass
  readonly start: number
  readonly end: number
}

/**
 * The value tail of the assignment-style classes stops at whitespace, quotes,
 * angle brackets, commas and closing delimiters, so a credential inside a JSON
 * string, an XML attribute or a Markdown link stays delimited and the
 * surrounding text survives masking.
 */
const SECRET_VALUE_TAIL = "[^\\s\"'<>,}\\])]"

const VALUE_END = "(?![^\\s\"'<>,}\\])])"

/**
 * An assignment whose value only REFERS to a secret (an environment lookup, a shell variable, a template
 * slot, an already-masked `[FILTERED]`, the `Bearer` scheme word, a literal such as null or example) holds no
 * credential, so describing credentials in notes and scripts is not a hit. Each reference must be the WHOLE
 * value: `process.env.X||hunter2`, `{{x}}secret` and `nullable-9fQ2...` keep the literal after the reference
 * and still match. `memfs/hooks-scripts.ts` mirrors this list as its ERE exclusion.
 */
const BALANCED_REFERENCE = "\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}|\\{\\{[^}\\n]*\\}\\}|\\[(?:redacted|filtered)\\]"
const REFERENCE_TOKEN = [
  "process\\.env\\.[A-Za-z_][A-Za-z0-9_]*",
  "os\\.environ(?:\\.get\\(|\\[)?",
  "env\\.[A-Za-z_][A-Za-z0-9_]*",
  // Balanced or bare, never half: `${FOO}secret` and `[FILTERED]secret` keep the literal and must match.
  BALANCED_REFERENCE,
  "\\$[A-Za-z_][A-Za-z0-9_]*",
  "\\*{3}",
  "(?:redacted|filtered)",
  "(?:bearer|changeme|placeholder|example|none|null|undefined|true|false)",
].join("|")

const REFERENCE_VALUE = `(?!(?:${REFERENCE_TOKEN})${VALUE_END})`
const bareValue = (minLength: number) =>
  `${REFERENCE_VALUE}(?:(?:${BALANCED_REFERENCE})+${SECRET_VALUE_TAIL}*|${SECRET_VALUE_TAIL}{${minLength},256})`

/**
 * A quoted value runs to its matching closing quote, so a value holding spaces or the other quote is masked whole and
 * the closing quote ends it. The reference exclusion holds for the whole quoted value; an empty or blank value, or one
 * consisting of a `<placeholder>` is no hit; horizontal whitespace may pad the reference or placeholder. A backslash
 * escapes the next character, so an escaped quote (`\"`) stays inside the value and only an unescaped quote closes it;
 * a run of backslashes pairs off, so `\\"` still closes. A value may span lines. Journal clipping can remove the
 * closing quote; in that case everything after the opening quote, line breaks included, is part of the credential.
 * The padding follows the leading whitespace run only through a reference, which never starts with whitespace, so
 * the lookahead scans a whitespace run once instead of backtracking over it.
 */
function quotedValue(quote: string, minLength: number): string {
  const unit = `(?:\\\\[\\s\\S]|[^${quote}\\\\])`
  const padded = `[ \\t]*(?:(?:${REFERENCE_TOKEN}|<[^<>${quote}\\r\\n]*>)[ \\t]*)?`
  const closed = `(?!${padded}${quote})${unit}{${minLength},}${quote}`
  const unclosed = `(?!${unit}*${quote}|${padded}$)[\\s\\S]{${Math.max(1, minLength - 1)},}`
  return `${quote}(?:${closed}|${unclosed})`
}

/** A key written as a JSON or YAML string (`"password": ...`) closes its quote before the separator. */
const KEY_CLOSING_QUOTE = `["']?`

/**
 * The value of an assignment-style class: double-quoted, single-quoted, or a bare tail. The bare tail may follow one
 * unclosed opening quote, which counts toward the minimum length: the pre-commit hook (memfs/hooks-scripts.ts) screens
 * such a value, so this screen must refuse it too, before the write lands (#9982).
 */
const assignedValue = (minLength: number): string =>
  `(?:${quotedValue('"', minLength)}|${quotedValue("'", minLength)}|${REFERENCE_WITH_LITERAL}|${bareValue(minLength)})`

export const SECRET_PATTERN_SOURCES: ReadonlyArray<readonly [SecretPatternClass, string, string]> = [
  ["aws_access_key", "\\bAKIA[0-9A-Z]{16}\\b", ""],
  [
    "credential_assignment",
    `\\b(?:bearer|token|api[_-]?key|secret|password|passwd|pwd)${KEY_CLOSING_QUOTE}\\s*[=:]\\s*${assignedValue(1)}`,
    "i",
  ],
  ["authorization_header", `\\bAuthorization\\s*:\\s*Bearer\\s+${bareValue(1)}`, "i"],
  ["openai_key", "\\bsk-(?:proj-)?[-_A-Za-z0-9]+\\b", ""],
  ["vendor_token", "\\b(?:ghp|github_pat|glpat|xox[baprs])[-_][-_A-Za-z0-9]+\\b", ""],
]

/**
 * Credential keys written with whitespace between the letters (`t o k e n`),
 * which the unsplit class cannot match. Applied only where no plain match
 * covers the span, so a normal assignment is never double-reported.
 */
const SPLIT_CREDENTIAL_ASSIGNMENT_SOURCE = `(?:a\\s*u\\s*t\\s*h\\s*o\\s*r\\s*i\\s*z\\s*a\\s*t\\s*i\\s*o\\s*n|p\\s*a\\s*s\\s*s\\s*w\\s*(?:o\\s*r\\s*)?d|s\\s*e\\s*c\\s*r\\s*e\\s*t|t\\s*o\\s*k\\s*e\\s*n|a\\s*p\\s*i\\s*[_-]?\\s*k\\s*e\\s*y)${KEY_CLOSING_QUOTE}\\s*[:=]\\s*${assignedValue(6)}`

/**
 * Every character a scan shadow treats differently: NBSP, the C0 controls other than TAB and LF, and Unicode format
 * characters. One set for the whole-text check and the per-character walk, so the fast way out cannot miss one.
 */
const NORMALIZED_CHARACTER = /[\u00a0\u0000-\u0008\u000b-\u001f\p{Cf}]/u

type FormatCharacterHandling = "drop" | "separate"

/**
 * Build a scan shadow of `text`: NBSP folds to a plain space, and C0 controls other than LF/TAB and
 * Unicode format characters (zero-width codepoints, bidi controls, BOM, tag characters) are either
 * dropped, which rejoins a secret split inside a word, or turned into a space, which keeps
 * the word boundary the patterns anchor on when one glues a word character to a secret. `map[i]` is
 * the original string index of shadow unit `i`, so a span found in the shadow maps back to the exact
 * original bytes to mask. A text with none of these characters, which is nearly every text, is its own
 * shadow: no walk and no map.
 */
function normalizeForSecretScan(text: string, formatCharacters: FormatCharacterHandling): Shadow {
  if (!NORMALIZED_CHARACTER.test(text)) return { shadow: text, map: null, seams: new Set() }
  let shadow = ""
  const map: number[] = []
  const seams = new Set<number>()
  let dropped = false
  for (let index = 0; index < text.length;) {
    // Walk by code point: a format character above U+FFFF (the tag block) is two UTF-16 units, and
    // neither lone surrogate matches the set, so a per-unit walk would keep it in the shadow.
    const code = text.codePointAt(index) ?? 0
    const width = code > 0xffff ? 2 : 1
    const char = text.slice(index, index + width)
    if (!NORMALIZED_CHARACTER.test(char)) {
      if (dropped) seams.add(shadow.length)
      dropped = false
      shadow += char
      for (let unit = 0; unit < width; unit += 1) map.push(index + unit)
    } else if (code === 0x00a0 || formatCharacters === "separate") {
      shadow += " "
      map.push(index)
    } else {
      dropped = true
    }
    index += width
  }
  return { shadow, map, seams }
}

/** `seams` are the shadow indices where a dropped character used to sit, i.e. where a word boundary may be hidden. */
type Shadow = {
  readonly shadow: string
  /** `null`: the shadow is the original text, so every index maps to itself. */
  readonly map: readonly number[] | null
  readonly seams: ReadonlySet<number>
}

function originalSpan({ map }: Shadow, start: number, end: number): { start: number; end: number } | undefined {
  const originalStart = map === null ? start : map[start]
  const originalLast = map === null ? end - 1 : map[end - 1]
  if (originalStart === undefined || originalLast === undefined) return undefined
  return { start: originalStart, end: originalLast + 1 }
}

function patternMatches(scan: Shadow, patternClass: SecretPatternClass, source: string, flags: string): SecretMatch[] {
  const found: SecretMatch[] = []
  const pattern = new RegExp(source, `${flags}g`)
  let match: RegExpExecArray | null
  while ((match = pattern.exec(scan.shadow)) !== null) {
    const span = originalSpan(scan, match.index, match.index + match[0].length)
    if (span !== undefined) found.push({ class: patternClass, ...span })
  }
  return found
}

/**
 * "Is this span fully inside an existing match?" in O(log n): existing matches sorted by start, with the
 * running maximum end, so the check is one binary search instead of a scan of every match.
 */
export function containmentIndex(
  matches: readonly Pick<SecretMatch, "start" | "end">[],
): (span: SecretMatch) => boolean {
  const sorted = [...matches].sort((a, b) => a.start - b.start)
  const maxEnd: number[] = []
  for (const [index, match] of sorted.entries()) maxEnd.push(Math.max(match.end, maxEnd[index - 1] ?? -1))
  return (span) => {
    let low = 0
    let high = sorted.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (sorted[middle].start <= span.start) low = middle + 1
      else high = middle
    }
    return low > 0 && maxEnd[low - 1] >= span.end
  }
}

const keepUncovered = (matches: SecretMatch[], candidates: readonly SecretMatch[]): void => {
  const covered = containmentIndex(matches)
  for (const candidate of candidates) if (!covered(candidate)) matches.push(candidate)
}

const WORD = /[A-Za-z0-9_]/
const LEADING_BOUNDARY = "\\b"

/** A JS `\b` between shadow indices `end - 1` and `end`, or a seam there (a dropped character that may hide one). */
const boundaryOrSeam = (scan: Shadow, end: number): boolean =>
  scan.seams.has(end) || WORD.test(scan.shadow[end - 1] ?? "") !== WORD.test(scan.shadow[end] ?? "")

/**
 * Boundary-anchored patterns retried around the seams of the joined shadow. A dropped character that glued a
 * word to a token hides the token's boundary, and the separated scan only sees the token up to its next inner
 * character, so neither pass alone masks the whole token. A match may start at a seam (its leading `\b` is the
 * seam) or, for patterns that also end in `\b`, at a real boundary. Its end is the furthest position that is a
 * boundary or a seam and where the whole pattern still matches, the way the regex itself would backtrack.
 * For a pattern ending in an unbounded run (`]+`), a start inside the previous accepted match reaches the same
 * run end, so it is skipped; that keeps the pass linear on long runs. A bounded tail (a fixed length, or a value
 * capped at 256 characters) can end past the accepted match from a later start, so those starts are still tried.
 */
function seamMatches(scan: Shadow): SecretMatch[] {
  if (scan.seams.size === 0) return []
  const seams = [...scan.seams].sort((a, b) => a - b)
  const found: SecretMatch[] = []
  for (const [patternClass, source, flags] of SECRET_PATTERN_SOURCES) {
    if (!source.startsWith(LEADING_BOUNDARY)) continue
    const trailing = source.endsWith(LEADING_BOUNDARY)
    const body = source.slice(LEADING_BOUNDARY.length, trailing ? -LEADING_BOUNDARY.length : undefined)
    const sticky = new RegExp(body, `${flags}y`)
    const whole = new RegExp(`^(?:${body})$`, flags)
    const starts = trailing ? mergeSorted(seams, boundaryStarts(scan, `${LEADING_BOUNDARY}${body}`, flags)) : seams
    const unboundedTail = body.endsWith("]+")
    let acceptedEnd = -1
    for (const start of starts) {
      if (unboundedTail && start < acceptedEnd) continue
      sticky.lastIndex = start
      const match = sticky.exec(scan.shadow)
      if (match === null) continue
      let end = start + match[0].length
      if (trailing) {
        while (end > start && !boundaryOrSeam(scan, end)) end -= 1
        if (end === start || !whole.test(scan.shadow.slice(start, end))) continue
      }
      // A match touching no seam is one the joined pass already reports.
      if (!scan.seams.has(start) && !scan.seams.has(end)) continue
      const span = originalSpan(scan, start, end)
      if (span === undefined) continue
      found.push({ class: patternClass, ...span })
      acceptedEnd = end
    }
  }
  return found
}

/** Start indices of the pattern's non-overlapping matches in the shadow. */
function boundaryStarts(scan: Shadow, source: string, flags: string): number[] {
  const starts: number[] = []
  const pattern = new RegExp(source, `${flags}g`)
  let match: RegExpExecArray | null
  while ((match = pattern.exec(scan.shadow)) !== null) starts.push(match.index)
  return starts
}

function mergeSorted(a: readonly number[], b: readonly number[]): number[] {
  const merged: number[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    const next = j >= b.length || (i < a.length && a[i] <= b[j]) ? a[i++] : b[j++]
    if (merged[merged.length - 1] !== next) merged.push(next)
  }
  return merged
}

export function scanSecretLikeMaterial(value: string): SecretMatch[] {
  if (!value) return []
  const joined = normalizeForSecretScan(value, "drop")
  const separated = normalizeForSecretScan(value, "separate")
  const matches: SecretMatch[] = []
  let pemOffset = 0
  while (true) {
    const block = findPemBlock(joined.shadow, pemOffset)
    if (block === undefined) break
    const span = originalSpan(joined, block.start, block.end)
    if (span !== undefined) matches.push({ class: "pem_block", ...span })
    pemOffset = block.end
  }
  for (const [patternClass, source, flags] of SECRET_PATTERN_SOURCES)
    matches.push(...patternMatches(joined, patternClass, source, flags))
  // A format character between a word character and a secret hides the secret's leading or trailing
  // \b once dropped; the separated shadow keeps that boundary. A separated match is kept unless a joined
  // match already covers all of it: one that only overlaps (a token read through the next key) would
  // otherwise leave the rest of the secret unmasked. The split pass follows the same rule. Masking merges
  // the overlapping spans.
  keepUncovered(
    matches,
    SECRET_PATTERN_SOURCES.flatMap(([patternClass, source, flags]) =>
      patternMatches(separated, patternClass, source, flags),
    ),
  )
  keepUncovered(matches, seamMatches(joined))
  keepUncovered(matches, patternMatches(joined, "split_credential_assignment", SPLIT_CREDENTIAL_ASSIGNMENT_SOURCE, "i"))
  return matches.sort((a, b) => a.start - b.start || a.end - b.end)
}

export function containsSecretLikeMaterial(value: string): boolean {
  return scanSecretLikeMaterial(value).length > 0
}

export function redactSecretLikeMaterial(value: string): string {
  if (!value) return ""
  return maskSecretMatches(value, scanSecretLikeMaterial(value))
}

type MaskRange = { start: number; end: number }

export function maskSecretMatches(value: string, matches: readonly MaskRange[]): string {
  if (matches.length === 0) return value
  const merged: MaskRange[] = []
  for (const match of matches) {
    const last = merged[merged.length - 1]
    if (last !== undefined && match.start <= last.end) {
      last.end = Math.max(last.end, match.end)
    } else {
      merged.push({ start: match.start, end: match.end })
    }
  }
  let redacted = ""
  let cursor = 0
  for (const span of merged) {
    redacted += value.slice(cursor, span.start) + maskSpan(value.slice(span.start, span.end))
    cursor = span.end
  }
  return `${redacted}${value.slice(cursor)}`
}

/** A key written as a string (`apiKey": "..."`) up to the opening quote of its quoted value, then that value. */
const QUOTED_KEY_QUOTED_VALUE = /^([^"'\r\n]*["']\s*[:=]\s*)(["'])[^\r\n]*\2$/

/**
 * A credential written as a quoted key and a quoted value (JSON, YAML) keeps its key, separator and quotes, and only
 * the value between the quotes is masked, so `{"apiKey":"v"}` stays readable JSON (`{"apiKey":"***"}`).
 */
function maskSpan(span: string): string {
  const quoted = QUOTED_KEY_QUOTED_VALUE.exec(span)
  if (quoted === null) return MASK
  const [, key, quote] = quoted
  return `${key}${quote}${MASK}${quote}`
}

function findPemBlock(value: string, from = 0): { readonly start: number; readonly end: number } | undefined {
  const begin = value.indexOf("-----BEGIN ", from)
  if (begin < 0) return undefined
  const labelEnd = value.indexOf("-----", begin + 11)
  if (labelEnd < 0 || labelEnd - (begin + 11) > 64) return undefined
  const label = value.slice(begin + 11, labelEnd)
  if (label.length === 0 || /[^A-Za-z0-9 ]/.test(label)) return undefined
  let endMarker = value.indexOf("-----END ", labelEnd + 5)
  while (endMarker >= 0) {
    const endLabelStart = endMarker + 9
    const endLabelEnd = value.indexOf("-----", endLabelStart)
    if (endLabelEnd >= 0 && value.slice(endLabelStart, endLabelEnd) === label) {
      return { start: begin, end: endLabelEnd + 5 }
    }
    endMarker = value.indexOf("-----END ", endLabelEnd >= 0 ? endLabelEnd + 5 : endLabelStart)
  }
  return undefined
}

/**
 * `scheme://user:pass@` and `scheme://user@` inside arbitrary text.
 *
 * The userinfo character class deliberately excludes `/` and `@` so the match
 * cannot run past an authority boundary and swallow a path segment.
 *
 * The scheme is matched backwards from each "://" instead of by a leading
 * `[a-z][a-z0-9+.-]*` (#14864): a regex scheme can start at every letter of a
 * long run and rescan the run each time, quadratic in the run's length. The
 * walk back stops at the previous match's end, as the global regex's resume
 * point did, and the scheme starts at the first letter of the run, which is the
 * leftmost start the regex would have tried, so the matches are the same.
 */
const URL_SCHEME_CHARACTER = /[a-z0-9+.-]/i
const URL_SCHEME_FIRST = /[a-z]/i
const URL_USERINFO_AFTER_SCHEME = /([^/@\s:]{1,256})(?::([^/@\s]{0,256}))?@/y

export function maskUrlUserinfo(value: string): string {
  let redacted = ""
  let cursor = 0
  let from = 0
  for (let separator = value.indexOf("://", from); separator >= 0; separator = value.indexOf("://", from)) {
    let start = separator
    while (start > cursor && URL_SCHEME_CHARACTER.test(value.charAt(start - 1))) start--
    while (start < separator && !URL_SCHEME_FIRST.test(value.charAt(start))) start++
    URL_USERINFO_AFTER_SCHEME.lastIndex = separator + 3
    const userinfo = start < separator ? URL_USERINFO_AFTER_SCHEME.exec(value) : null
    if (userinfo === null) {
      from = separator + 1
      continue
    }
    redacted += `${value.slice(cursor, separator + 3)}${userinfo[2] === undefined ? MASK : `${MASK}:${MASK}`}@`
    cursor = URL_USERINFO_AFTER_SCHEME.lastIndex
    from = cursor
  }
  return `${redacted}${value.slice(cursor)}`
}

/**
 * scp-style `user@host:path` (no scheme), anchored on a word boundary so a
 * plain email address inside a sentence is not rewritten into a URL shape.
 */
const SCP_USERINFO = /(^|[\s'"(<])([^\s:/@]{1,256})@([^\s:/@]{1,256}):/g

/** Only a configured Git remote disambiguates an SCP destination from a password suffix. */
export function redactRemoteUrl(value: string): string {
  const [scp] = value.matchAll(SCP_USERINFO)
  return redactUrl(scp?.index === 0 && !scp[1] ? MASK + value.slice(scp[2].length) : value)
}

/**
 * Mask credentials in a URL, or in free text containing URLs.
 *
 * Both halves of a `user:password` pair are masked: the username of a token
 * pair is often the secret itself (`x-access-token:<token>` is the inverse of
 * `<token>:x-oauth-basic`), and a bare username still leaks account identity.
 * URLs without userinfo - `file://`, plain `https://` and local paths - are
 * returned unchanged.
 */
export function redactUrl(value: string): string {
  if (value.includes("://")) value = maskUrlUserinfo(value)
  if (!value.includes("@")) return redactSecretLikeMaterial(value)
  // SCP userinfo may include the assignment key. Merge both ranges before replacing either.
  const ranges: MaskRange[] = [...scanSecretLikeMaterial(value)]
  for (const match of value.matchAll(SCP_USERINFO)) {
    const start = match.index + match[1].length
    ranges.push({ start, end: start + match[2].length })
  }
  return maskSecretMatches(
    value,
    ranges.sort((a, b) => a.start - b.start),
  )
}
