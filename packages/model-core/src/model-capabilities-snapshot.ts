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
const LIMIT_FIELDS = ["context", "input", "output"] as const

/**
 * Providers disagree about the limits of a model they share, and a single one may be far off. The value most of them
 * give counts; of two equally common ones, the smaller. Zero stands for an unknown limit. An input limit is the
 * exception of a few providers, so it counts only when most of them have one.
 */
function commonLimit(limits: readonly SnapshotLimit[]): SnapshotLimit | undefined {
  const common: { -readonly [K in keyof SnapshotLimit]: SnapshotLimit[K] } = {}
  for (const field of LIMIT_FIELDS) {
    const counts = new Map<number, number>()
    for (const limit of limits) {
      const value = limit[field]
      if (value !== undefined && value > 0) counts.set(value, (counts.get(value) ?? 0) + 1)
    }
    const [best] = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])
    if (best === undefined) continue
    const given = [...counts.values()].reduce((total, count) => total + count, 0)
    if (field === "input" && given * 2 <= limits.length) continue
    common[field] = best[0]
  }
  return Object.keys(common).length > 0 ? common : undefined
}

export function buildModelCapabilitiesSnapshotFromModelsDev(
  raw: unknown,
  includeModel?: IncludeModel,
): ModelCapabilitiesSnapshot {
  const models: Record<string, ModelCapabilitiesSnapshotEntry> = {}
  const limits = new Map<string, SnapshotLimit[]>()
  const providers = isRecord(raw) ? raw : {}

  for (const providerValue of Object.values(providers)) {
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
      if (limit) limits.set(key, [...(limits.get(key) ?? []), limit])
    }
  }
  for (const [key, given] of limits) {
    const limit = commonLimit(given)
    const entry = models[key]
    if (limit && entry) models[key] = { ...entry, limit }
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
