import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"

type ReadonlyDocument = Readonly<Record<string, unknown>>
type KeyPath = readonly string[]

/** How much a value permits: a project's value counts only when it permits no more than the user's. */
type Rank = (value: unknown) => number

const lower: Rank = (value) => (typeof value === "number" ? value : Number.POSITIVE_INFINITY)
const offIsStricter: Rank = (value) => (value === false ? 0 : 1)

type Cap = {
  /** Dotted keys of the setting. */
  readonly at: string
  readonly rank: Rank
}

/**
 * Every number or switch of the user's that a project may tighten and not lift. A new one is one row here. Only what the
 * user wrote is a ceiling: without it a project's value counts as before.
 */
const CAPS: readonly Cap[] = [
  { at: "telemetry.enabled", rank: offIsStricter },
  { at: "telemetry.rawTurnSampleRate", rank: lower },
]

function valueAt(document: unknown, path: KeyPath): unknown {
  return path.reduce<unknown>(
    (node, key) => (isPlainRecord(node) && Object.hasOwn(node, key) ? node[key] : undefined),
    document,
  )
}

/** A copy of the document with the value at `path` replaced, or left out when there is none to put there. */
function withValue(document: ReadonlyDocument, path: KeyPath, value: unknown): Record<string, unknown> {
  const [head = "", ...rest] = path
  const copy = { ...document }
  const child = copy[head]
  if (rest.length > 0) copy[head] = withValue(isPlainRecord(child) ? child : {}, rest, value)
  else if (value === undefined) delete copy[head]
  else copy[head] = value
  return copy
}

export const cappedPaths = (): KeyPath[] => CAPS.map(({ at }) => at.split("."))

export function keepUserCaps(own: ReadonlyDocument, merged: ReadonlyDocument): Record<string, unknown> {
  let kept: Record<string, unknown> = { ...merged }
  for (const { at, rank } of CAPS) {
    const path = at.split(".")
    const ceiling = valueAt(own, path)
    const set = valueAt(kept, path)
    if (ceiling !== undefined && set !== undefined && rank(set) > rank(ceiling)) kept = withValue(kept, path, ceiling)
  }
  return kept
}
