import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"

type ReadonlyDocument = Readonly<Record<string, unknown>>
type KeyPath = readonly string[]

/** How much a value permits: a project's value counts only when it permits no more than the user's. */
type Rank = (value: unknown) => number

const lower: Rank = (value) => (typeof value === "number" ? value : Number.POSITIVE_INFINITY)
const zeroIsUnlimited: Rank = (value) => (typeof value === "number" && value > 0 ? value : Number.POSITIVE_INFINITY)
const offIsStricter: Rank = (value) => (value === false ? 0 : 1)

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
  { at: "telemetry.rawTurnSampleRate", rank: lower },
  { at: "session_wake.wake_limit", rank: zeroIsUnlimited },
  { at: "memory.runtime.max_bytes", rank: zeroIsUnlimited },
  { at: "memory.agents.*.runtime.max_bytes", rank: zeroIsUnlimited, otherwise: "memory.runtime.max_bytes" },
  { at: "task.default_concurrency", rank: zeroIsUnlimited },
  { at: "task.global_concurrency", rank: zeroIsUnlimited },
  { at: "task.provider_concurrency.*", rank: zeroIsUnlimited, otherwise: "task.default_concurrency" },
  { at: "task.model_concurrency.*", rank: zeroIsUnlimited, otherwise: "task.default_concurrency" },
  { at: "task.residency_max_children", rank: lower },
  { at: "task.max_depth", rank: lower },
  { at: "task.team.max_members", rank: lower },
  { at: "task.team.max_parallel_members", rank: lower },
  { at: "task.team.max_wall_clock_minutes", rank: lower },
  { at: "task.dag.max_nodes_per_run", rank: lower },
  { at: "task.dag.max_runs_per_session", rank: lower },
  { at: "agents.*.max_depth", rank: lower, otherwise: "task.max_depth" },
  { at: "background_task.defaultConcurrency", rank: zeroIsUnlimited },
  {
    at: "background_task.providerConcurrency.*",
    rank: zeroIsUnlimited,
    otherwise: "background_task.defaultConcurrency",
  },
  { at: "background_task.modelConcurrency.*", rank: zeroIsUnlimited, otherwise: "background_task.defaultConcurrency" },
  { at: "background_task.maxDepth", rank: lower },
  { at: "background_task.maxLiveDescendantsPerRoot", rank: zeroIsUnlimited },
  { at: "background_task.maxToolCalls", rank: lower },
  { at: "background_task.circuitBreaker.maxToolCalls", rank: lower, otherwise: "background_task.maxToolCalls" },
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

export function keepUserCaps(own: ReadonlyDocument, merged: ReadonlyDocument): Record<string, unknown> {
  let kept: Record<string, unknown> = { ...merged }
  for (const { at, rank, otherwise } of CAPS) {
    const lanes = OWN_LANES[at]
    for (const [path, name] of places(merged, at.split("."))) {
      const set = valueAt(own, path)
      const provider = name.split("/")[0] ?? name
      if (set === undefined && lanes !== undefined && valueAt(own, [...lanes.split("."), provider]) !== undefined) {
        kept = withValue(kept, path, undefined)
        continue
      }
      const ceiling =
        set ??
        (otherwise === undefined
          ? undefined
          : valueAt(
              own,
              otherwise.split(".").map((key) => (key === "*" ? name : key)),
            ))
      if (ceiling !== undefined && rank(valueAt(kept, path)) > rank(ceiling)) kept = withValue(kept, path, ceiling)
    }
  }
  return kept
}
