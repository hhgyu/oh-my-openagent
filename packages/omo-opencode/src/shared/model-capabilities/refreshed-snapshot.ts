import * as z from "zod"
import type { ModelCapabilitiesSnapshot } from "@oh-my-opencode/model-core"

const SnapshotEntrySchema = z.object({
  id: z.string(),
  family: z.string().optional(),
  reasoning: z.boolean().optional(),
  temperature: z.boolean().optional(),
  toolCall: z.boolean().optional(),
  modalities: z.object({ input: z.array(z.string()).optional(), output: z.array(z.string()).optional() }).optional(),
  limit: z
    .object({ context: z.number().optional(), input: z.number().optional(), output: z.number().optional() })
    .optional(),
  lowerOutputLimits: z.record(z.string(), z.number()).optional(),
})

const SnapshotSchema = z.object({
  generatedAt: z.iso.datetime(),
  sourceUrl: z.string(),
  models: z.record(z.string(), SnapshotEntrySchema),
})

type RefreshedSnapshotReaderOptions = {
  /** The parsed cache file, or null when it is missing or unreadable (the cache store logs that itself). */
  readCache: () => unknown
  log: (message: string, data: Record<string, unknown>) => void
}

/** Returns the refreshed list unless it is damaged or older than the bundled one; each file is judged and logged once. */
export function createRefreshedSnapshotReader({ readCache, log }: RefreshedSnapshotReaderOptions) {
  let judged: { cached: unknown; bundledAt: string; snapshot: ModelCapabilitiesSnapshot | undefined } | undefined

  function judge(cached: unknown, bundledAt: string): ModelCapabilitiesSnapshot | undefined {
    const parsed = SnapshotSchema.safeParse(cached)
    if (!parsed.success) {
      log("[model-capabilities] Ignored the refreshed list: it is damaged", { issue: parsed.error.issues[0] })
      return undefined
    }
    const { generatedAt } = parsed.data
    if (Date.parse(generatedAt) < Date.parse(bundledAt)) {
      log("[model-capabilities] Ignored the refreshed list: it is older than the bundled one", {
        generatedAt,
        bundledAt,
      })
      return undefined
    }
    return parsed.data
  }

  return function readRefreshedSnapshot(bundledAt: string): ModelCapabilitiesSnapshot | undefined {
    const cached = readCache()
    if (cached === null) return undefined
    if (judged === undefined || judged.cached !== cached || judged.bundledAt !== bundledAt) {
      judged = { cached, bundledAt, snapshot: judge(cached, bundledAt) }
    }
    return judged.snapshot
  }
}
