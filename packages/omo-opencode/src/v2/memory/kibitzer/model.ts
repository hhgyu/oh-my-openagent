// Which model answers for the resident Kibitzer (port of omo-senpi `kibitzer/sidecar-model.ts`). The
// child is pinned to `memory.recall.category` (default `quick`): an advisor reading a live transcript
// must never land on an arbitrary, possibly frontier-priced model, so the registry and parent-session
// rungs the reflection worker tolerates are refused and the category's own chain (user candidates
// plus the builtin category ladder, filtered to consented, catalog-available providers) is the only
// ladder. A retryable model failure retires a candidate for the sidecar's life; once every candidate
// is retired the whole ladder is offered again. One model outside the category is allowed, only with
// `memory.recall.session_model_fallback` on: the session's own, when the default category has no usable
// model and the user configured none for it. Otherwise, when nothing resolves the wake is skipped: the
// child is never staged without a model, so the host default model never runs the judge.

import { OmoMemorySettingsSchema, type OmoConfig } from "@oh-my-opencode/omo-config-core"
import type { CatalogModel } from "../../host/model-catalog"
import type { BoundMemorySession } from "../binding"
import { resolveRecallSettings } from "../config"
import { availableFactsModels } from "../facts-model"
import { resolveReflectionModel } from "../reflection-model"
import { reflectionCandidate } from "../reflection-model-ladder"
import type { KibitzerChildModel, KibitzerModelPick } from "./contract"

export type KibitzerModelResolution =
  | {
      readonly kind: "resolved"
      readonly category: string
      readonly candidates: readonly KibitzerChildModel[]
      /** The session's own model answers because the category has none. */
      readonly sessionModel?: true
    }
  | { readonly kind: "unavailable"; readonly category: string; readonly detail: string }

const DEFAULT_CATEGORY = "quick"

/** `sessionModel` is passed only when the user opted into it. */
export function resolveKibitzerModel(
  category: string,
  config: OmoConfig,
  catalog: readonly CatalogModel[] | undefined,
  consented: ReadonlySet<string>,
  sessionModel?: string,
): KibitzerModelResolution {
  const resolution = resolveInCategory(category, config, catalog, consented)
  if (resolution.kind === "resolved" || sessionModel === undefined || catalog === undefined) return resolution
  const own = config.categories?.[category]
  if (category !== DEFAULT_CATEGORY || own?.model !== undefined || own?.models !== undefined || own?.disable === true)
    return resolution
  if (!availableFactsModels(catalog, config).includes(sessionModel)) return resolution
  return {
    kind: "resolved",
    category,
    candidates: [reflectionCandidate(sessionModel, "low", catalog)],
    sessionModel: true,
  }
}

function resolveInCategory(
  category: string,
  config: OmoConfig,
  catalog: readonly CatalogModel[] | undefined,
  consented: ReadonlySet<string>,
): KibitzerModelResolution {
  const resolution = resolveReflectionModel(category, config, catalog, undefined, consented)
  if (resolution.kind === "unavailable") {
    const providers = resolution.missingProviders?.join(", ") ?? ""
    return {
      kind: "unavailable",
      category,
      detail: `Kibitzer recall category "${category}" could not resolve a usable model (cause: ${resolution.cause})${providers === "" ? "" : `; missing providers: ${providers}`}`,
    }
  }
  if (resolution.source !== undefined)
    return {
      kind: "unavailable",
      category,
      detail: `Kibitzer recall category "${category}" has no usable model; a model outside the category is refused`,
    }
  return {
    kind: "resolved",
    category: resolution.category,
    candidates: [
      { model: resolution.model, ...(resolution.variant === undefined ? {} : { variant: resolution.variant }) },
      ...(resolution.fallbacks ?? []),
    ],
  }
}

/** The first candidate no earlier wake retired; the whole ladder again once every candidate is retired. */
export function pickKibitzerModel(
  resolution: KibitzerModelResolution,
  retired: ReadonlySet<string>,
): KibitzerModelPick {
  if (resolution.kind === "unavailable") return resolution
  const open = resolution.candidates.find((candidate) => !retired.has(candidate.model))
  const model = open ?? resolution.candidates[0]
  return model === undefined
    ? { kind: "unavailable", category: resolution.category, detail: "Kibitzer recall category resolved no candidate" }
    : {
        kind: "resolved",
        model,
        ...(resolution.sessionModel === undefined ? {} : { sessionModelFor: resolution.category }),
      }
}

export interface KibitzerModelResolverDeps {
  readonly loadConfig: (cwd: string) => OmoConfig
  readonly catalog: (() => Promise<readonly CatalogModel[]>) | undefined
  readonly consentedProviders: () => Promise<ReadonlySet<string>>
}

/** Resolved per seed like Native: the category from the freshly loaded config, the catalog and provider consent live. */
export function createKibitzerModelResolver(
  deps: KibitzerModelResolverDeps,
): (bound: BoundMemorySession, sessionModel?: () => Promise<string | undefined>) => Promise<KibitzerModelResolution> {
  return async (bound, sessionModel) => {
    const config = deps.loadConfig(bound.directory)
    const recall = resolveRecallSettings(config.memory ?? OmoMemorySettingsSchema.parse({}), bound.identity)
    const category = recall.category
    try {
      const [catalog, consented] = await Promise.all([deps.catalog?.(), deps.consentedProviders()])
      const inCategory = resolveKibitzerModel(category, config, catalog, consented)
      // The parent is only asked when its model could be used: a failed lookup must not cost a healthy judge.
      if (inCategory.kind === "resolved" || !recall.session_model_fallback) return inCategory
      return resolveKibitzerModel(category, config, catalog, consented, await sessionModel?.())
    } catch (error) {
      return {
        kind: "unavailable",
        category,
        detail: `Kibitzer could not resolve a recall model: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }
}
