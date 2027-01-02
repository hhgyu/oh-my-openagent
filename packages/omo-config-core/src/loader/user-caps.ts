import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"

type ReadonlyDocument = Readonly<Record<string, unknown>>
type KeyPath = readonly string[]

/**
 * How much a value permits: a project's value counts only when it permits no more than the user's. `undefined` is a value
 * the setting does not take. The schema drops it later and the default would stand in, so it never counts as tighter.
 */
type Rank = (value: unknown) => number | undefined

const UNLIMITED = Number.POSITIVE_INFINITY
const wholeFrom =
  (min: number): Rank =>
  (value) =>
    typeof value === "number" && Number.isInteger(value) && value >= min ? value : undefined
const count = wholeFrom(0)
const positive = wholeFrom(1)
const toolCalls = wholeFrom(10)
const share: Rank = (value) => (typeof value === "number" && value >= 0 && value <= 1 ? value : undefined)
const zeroIsUnlimited: Rank = (value) => {
  const rank = count(value)
  return rank === 0 ? UNLIMITED : rank
}
/** The OpenCode plugin's concurrency settings take any number from zero, which is no limit. */
const slots: Rank = (value) => (typeof value === "number" && value >= 0 ? value || UNLIMITED : undefined)
const children: Rank = (value) => (value === "unlimited" ? UNLIMITED : count(value))
/** A switch, or the section that holds one. */
const offIsStricter: Rank = (value) => {
  if (value === false) return 0
  return value === true || isPlainRecord(value) ? 1 : undefined
}

type Cap = {
  /** Dotted keys of the setting; `*` stands for every name at that place. */
  readonly at: string
  readonly rank: Rank
  /** Where the user's ceiling is when they set nothing at `at`: what the runtime reads next. */
  readonly otherwise?: string
}

/**
 * Every number or switch of the user's that a project may tighten and not lift. A new one is one row here. Only what the
 * user wrote is a ceiling: without it a project's value counts as before.
 */
const CAPS: readonly Cap[] = [
  // The OpenCode plugin writes its opt-out as a bare switch.
  { at: "telemetry", rank: offIsStricter },
  { at: "telemetry.enabled", rank: offIsStricter },
  { at: "telemetry.rawTurnSampleRate", rank: share },
  { at: "session_wake.wake_limit", rank: zeroIsUnlimited },
  { at: "memory.runtime.max_bytes", rank: zeroIsUnlimited },
  { at: "memory.agents.*.runtime.max_bytes", rank: zeroIsUnlimited, otherwise: "memory.runtime.max_bytes" },
  { at: "task.default_concurrency", rank: zeroIsUnlimited },
  { at: "task.global_concurrency", rank: zeroIsUnlimited },
  { at: "task.provider_concurrency.*", rank: zeroIsUnlimited, otherwise: "task.default_concurrency" },
  { at: "task.model_concurrency.*", rank: zeroIsUnlimited, otherwise: "task.default_concurrency" },
  { at: "task.residency_max_children", rank: children },
  { at: "task.max_depth", rank: count },
  { at: "task.team.max_members", rank: positive },
  { at: "task.team.max_parallel_members", rank: positive },
  { at: "task.team.max_wall_clock_minutes", rank: positive },
  { at: "task.dag.max_nodes_per_run", rank: positive },
  { at: "task.dag.max_runs_per_session", rank: positive },
  { at: "agents.*.max_depth", rank: count, otherwise: "task.max_depth" },
  { at: "background_task.defaultConcurrency", rank: slots },
  {
    at: "background_task.providerConcurrency.*",
    rank: slots,
    otherwise: "background_task.defaultConcurrency",
  },
  { at: "background_task.modelConcurrency.*", rank: slots, otherwise: "background_task.defaultConcurrency" },
  { at: "background_task.maxDepth", rank: positive },
  { at: "background_task.maxLiveDescendantsPerRoot", rank: zeroIsUnlimited },
  { at: "background_task.maxToolCalls", rank: toolCalls },
  { at: "background_task.circuitBreaker.maxToolCalls", rank: toolCalls, otherwise: "background_task.maxToolCalls" },
]

/** A model's own key is a lane of its own: beside a provider the user capped it would add slots to theirs. */
const OWN_LANES: Readonly<Record<string, string>> = {
  "task.model_concurrency.*": "task.provider_concurrency",
  "background_task.modelConcurrency.*": "background_task.providerConcurrency",
}

function valueAt(document: unknown, path: KeyPath): unknown {
  return path.reduce<unknown>(
    (node, key) => (isPlainRecord(node) && Object.hasOwn(node, key) ? node[key] : undefined),
    document,
  )
}

/** The places `pattern` names in a document, each with the name its `*` stood for. */
function places(document: unknown, pattern: KeyPath, path: KeyPath = [], name = ""): [KeyPath, string][] {
  const [head, ...rest] = pattern
  if (head === undefined) return [[path, name]]
  if (!isPlainRecord(document)) return []
  const keys = head === "*" ? Object.keys(document) : Object.hasOwn(document, head) ? [head] : []
  return keys.flatMap((key) => places(document[key], rest, [...path, key], head === "*" ? key : name))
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

/** Every setting of a document that a cap applies to, outside the agents, whose fields are reported by name. */
export function cappedPaths(document: ReadonlyDocument): KeyPath[] {
  return CAPS.flatMap(({ at }) =>
    at.startsWith("agents.")
      ? []
      : places(document, at.split("."))
          .map(([path]) => path)
          // A section is reported by the settings in it.
          .filter((path) => !isPlainRecord(valueAt(document, path))),
  )
}

/** The user's own value where there is one, else what the runtime reads next for them. */
function ceilingAt(own: ReadonlyDocument, path: KeyPath, name: string, otherwise: string | undefined): unknown {
  const set = valueAt(own, path)
  if (set !== undefined || otherwise === undefined) return set
  return valueAt(
    own,
    otherwise.split(".").map((key) => (key === "*" ? name : key)),
  )
}

export function keepUserCaps(own: ReadonlyDocument, merged: ReadonlyDocument): Record<string, unknown> {
  let kept: Record<string, unknown> = { ...merged }
  for (const { at, rank, otherwise } of CAPS) {
    const pattern = at.split(".")
    const lanes = OWN_LANES[at]
    // The user's own places too: a malformed parent in a project's file leaves none of them in the merged settings.
    const targets = new Map(
      [...places(merged, pattern), ...places(own, pattern)].map((place) => [place[0].join("."), place]),
    )
    for (const [path, name] of targets.values()) {
      const set = valueAt(own, path)
      const value = valueAt(kept, path)
      const provider = name.split("/")[0] ?? name
      if (set === undefined && lanes !== undefined && valueAt(own, [...lanes.split("."), provider]) !== undefined) {
        if (value !== undefined) kept = withValue(kept, path, undefined)
        continue
      }
      const ceiling = ceilingAt(own, path, name, otherwise)
      const limit = ceiling === undefined ? undefined : rank(ceiling)
      if (limit === undefined) continue
      if (value === undefined) {
        if (set !== undefined) kept = withValue(kept, path, set)
        continue
      }
      const asked = rank(value)
      // Without a value of the user's here, one that cannot count is left out and what the runtime reads next stands.
      if (asked === undefined) kept = withValue(kept, path, set)
      else if (asked > limit) kept = withValue(kept, path, ceiling)
    }
  }
  return kept
}
