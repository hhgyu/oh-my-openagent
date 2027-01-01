import type { ModelCapabilitiesSnapshot, ModelCapabilitiesSnapshotEntry } from "./model-capabilities"

export const MODELS_DEV_SOURCE_URL = "https://models.dev/api.json"

type FetchImpl = (input: string) => Promise<Response>
type IncludeModel = (id: string, model: Readonly<Record<string, unknown>>) => boolean

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }

  const result = value.filter((item): item is string => typeof item === "string")
  return result.length > 0 ? result : undefined
}

function normalizeSnapshotEntry(rawModelID: string, rawModel: unknown): ModelCapabilitiesSnapshotEntry | undefined {
  if (!isRecord(rawModel)) {
    return undefined
  }

  const id = readString(rawModel.id) ?? rawModelID
  const family = readString(rawModel.family)
  const reasoning = readBoolean(rawModel.reasoning)
  const temperature = readBoolean(rawModel.temperature)
  const toolCall = readBoolean(rawModel.tool_call)

  const rawModalities = isRecord(rawModel.modalities) ? rawModel.modalities : undefined
  const modalitiesInput = readStringArray(rawModalities?.input)
  const modalitiesOutput = readStringArray(rawModalities?.output)
  const modalities =
    modalitiesInput || modalitiesOutput
      ? {
          ...(modalitiesInput ? { input: modalitiesInput } : {}),
          ...(modalitiesOutput ? { output: modalitiesOutput } : {}),
        }
      : undefined

  const rawLimit = isRecord(rawModel.limit) ? rawModel.limit : undefined
  const limitContext = readNumber(rawLimit?.context)
  const limitInput = readNumber(rawLimit?.input)
  const limitOutput = readNumber(rawLimit?.output)
  const limit =
    limitContext !== undefined || limitInput !== undefined || limitOutput !== undefined
      ? {
          ...(limitContext !== undefined ? { context: limitContext } : {}),
          ...(limitInput !== undefined ? { input: limitInput } : {}),
          ...(limitOutput !== undefined ? { output: limitOutput } : {}),
        }
      : undefined

  return {
    id,
    ...(family ? { family } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(toolCall !== undefined ? { toolCall } : {}),
    ...(modalities ? { modalities } : {}),
    ...(limit ? { limit } : {}),
  }
}

function mergeSnapshotEntries(
  existing: ModelCapabilitiesSnapshotEntry | undefined,
  incoming: ModelCapabilitiesSnapshotEntry,
): ModelCapabilitiesSnapshotEntry {
  if (!existing) {
    return incoming
  }

  const mergedModalities =
    existing.modalities || incoming.modalities
      ? {
          ...existing.modalities,
          ...incoming.modalities,
        }
      : undefined

  return {
    ...existing,
    ...incoming,
    ...(mergedModalities ? { modalities: mergedModalities } : {}),
  }
}

type SnapshotLimit = NonNullable<ModelCapabilitiesSnapshotEntry["limit"]>

/** The value most providers give; of two equally common ones, the smaller. Zero stands for an unknown limit. */
function commonValue(values: readonly (number | undefined)[]): { value: number; given: number } | undefined {
  const counts = new Map<number, number>()
  for (const value of values) if (value !== undefined && value > 0) counts.set(value, (counts.get(value) ?? 0) + 1)
  const [best] = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])
  return best && { value: best[0], given: [...counts.values()].reduce((total, count) => total + count, 0) }
}

/**
 * Providers disagree about the limits of a model they share, and a single one may be far off, so the common value of
 * each limit counts. An input limit is the exception of a few providers: it counts only when most of them have one.
 */
function commonLimit(limits: readonly (SnapshotLimit | undefined)[]): SnapshotLimit | undefined {
  const context = commonValue(limits.map((limit) => limit?.context))?.value
  const input = commonValue(limits.map((limit) => limit?.input))
  const output = commonValue(limits.map((limit) => limit?.output))
  const withinContext = (value: number) => Math.min(value, context ?? value)
  const common = {
    ...(context !== undefined && { context }),
    ...(input && input.given * 2 > limits.length && { input: withinContext(input.value) }),
    ...(output && { output: withinContext(output.value) }),
  }
  return Object.keys(common).length > 0 ? common : undefined
}

/** The providers that allow less output than `output`, which a request to them must respect. */
function lowerOutputLimits(limits: ReadonlyMap<string, SnapshotLimit | undefined>, output: number | undefined) {
  const lower = [...limits].flatMap(([provider, limit]) =>
    limit?.output && output !== undefined && limit.output < output ? [[provider, limit.output] as const] : [],
  )
  return lower.length > 0 ? Object.fromEntries(lower) : undefined
}

export function buildModelCapabilitiesSnapshotFromModelsDev(
  raw: unknown,
  includeModel?: IncludeModel,
): ModelCapabilitiesSnapshot {
  const models: Record<string, ModelCapabilitiesSnapshotEntry> = {}
  // By model, the limit each provider gives it.
  const limits = new Map<string, Map<string, SnapshotLimit | undefined>>()
  const providers = isRecord(raw) ? raw : {}

  for (const [providerID, providerValue] of Object.entries(providers)) {
    if (!isRecord(providerValue)) {
      continue
    }

    const providerModels = providerValue.models
    if (!isRecord(providerModels)) {
      continue
    }

    for (const [rawModelID, rawModel] of Object.entries(providerModels)) {
      if (includeModel && isRecord(rawModel) && !includeModel(rawModelID, rawModel)) continue
      const normalizedEntry = normalizeSnapshotEntry(rawModelID, rawModel)
      if (!normalizedEntry) {
        continue
      }

      const key = normalizedEntry.id.toLowerCase()
      const { limit, ...entry } = normalizedEntry
      models[key] = mergeSnapshotEntries(models[key], entry)
      const given = limits.get(key) ?? new Map<string, SnapshotLimit | undefined>()
      limits.set(key, given.set(providerID, limit ?? given.get(providerID)))
    }
  }
  for (const [key, given] of limits) {
    const entry = models[key]
    if (!entry) continue
    // A router lists "vertex/model" with limits of its own, but the name is looked up for the provider it names.
    const slash = key.indexOf("/")
    const named = slash > 0 ? limits.get(key.slice(slash + 1))?.get(key.slice(0, slash)) : undefined
    const limit = named ?? commonLimit([...given.values()])
    const lower = named ? undefined : lowerOutputLimits(given, limit?.output)
    models[key] = { ...entry, ...(limit && { limit }), ...(lower && { lowerOutputLimits: lower }) }
  }

  return {
    generatedAt: new Date().toISOString(),
    sourceUrl: MODELS_DEV_SOURCE_URL,
    models,
  }
}

export async function fetchModelCapabilitiesSnapshot(
  args: {
    sourceUrl?: string
    fetchImpl?: FetchImpl
    includeModel?: IncludeModel
  } = {},
): Promise<ModelCapabilitiesSnapshot> {
  const sourceUrl = args.sourceUrl ?? MODELS_DEV_SOURCE_URL
  const fetchImpl = args.fetchImpl ?? fetch
  const response = await fetchImpl(sourceUrl)

  if (!response.ok) {
    throw new Error(`models.dev fetch failed with ${response.status}`)
  }

  const raw = await response.json()
  const snapshot = buildModelCapabilitiesSnapshotFromModelsDev(raw, args.includeModel)
  return {
    ...snapshot,
    sourceUrl,
  }
}
