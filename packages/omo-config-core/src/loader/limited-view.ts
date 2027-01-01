import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import { isDeepStrictEqual } from "node:util"

import { canonicalHarnessName, harnessBlockKey, type OmoHarnessId, type OmoLegacyHarnessId } from "../schema"
import { mergeOmoConfigRecords } from "./merge"
import { resolveOmoConfigView, type ResolveOmoConfigViewResult } from "./resolution"
import type { OmoConfigDiagnostic, OmoConfigRawLayer } from "./types"
import { cappedPaths } from "./user-caps"
import { keepUserLimits, type KeepUserLimitsOptions, LIMIT_FIELDS } from "./user-limits"

export type ResolveLimitedOmoConfigViewOptions = KeepUserLimitsOptions & {
  readonly layers: readonly OmoConfigRawLayer[]
  readonly harness?: OmoHarnessId | OmoLegacyHarnessId
  readonly profile?: string
}

export type LimitedOmoConfigView = ResolveOmoConfigViewResult & {
  /** The same view of the user's own files alone. */
  readonly own: Readonly<Record<string, unknown>>
  /** What a project's file says that would lift a limit of the user's, one notice for each file. */
  readonly ignored: readonly OmoConfigDiagnostic[]
}

type KeyPath = readonly string[]

const mergeLayers = (layers: readonly OmoConfigRawLayer[]): Record<string, unknown> =>
  layers.reduce<Record<string, unknown>>((merged, layer) => mergeOmoConfigRecords(merged, layer.config), {})

function valueAt(document: unknown, path: KeyPath): unknown {
  return path.reduce<unknown>(
    (node, key) => (isPlainRecord(node) && Object.hasOwn(node, key) ? node[key] : undefined),
    document,
  )
}

/** Whether the merged value asked for more than what is left of it. */
function isLifted(merged: unknown, kept: unknown): boolean {
  if (isDeepStrictEqual(merged, kept)) return false
  if (Array.isArray(merged) && Array.isArray(kept))
    return merged.length === 0 || merged.some((entry) => !kept.some((left) => isDeepStrictEqual(left, entry)))
  if (!isPlainRecord(kept)) return true
  return isPlainRecord(merged)
    ? Object.entries(merged).some(([pattern, value]) => kept[pattern] !== value)
    : Object.values(kept).some((value) => value !== merged)
}

function liftedPaths(merged: unknown, kept: unknown): KeyPath[] {
  return ["agents", "categories"].flatMap((section) => {
    const all = valueAt(merged, [section])
    if (all === undefined) return []
    if (!isPlainRecord(all)) return isDeepStrictEqual(all, valueAt(kept, [section])) ? [] : [[section]]
    return Object.entries(all).flatMap(([name, worker]) => {
      const left = valueAt(kept, [section, name])
      if (!isPlainRecord(worker)) return isDeepStrictEqual(worker, left) ? [] : [[section, name]]
      return LIMIT_FIELDS.flatMap((field) => {
        const value = worker[field]
        const path = [section, name, field]
        if (value === undefined) return []
        if (!isPlainRecord(value)) return isLifted(value, valueAt(left, [field])) ? [path] : []
        return Object.entries(value).flatMap(([key, entry]) =>
          isLifted(entry, valueAt(left, [field, key])) ? [[...path, key]] : [],
        )
      })
    })
  })
}

/** Each place of a file a view is made of, as the keys that lead to it. */
function viewPrefixes(harness: ResolveLimitedOmoConfigViewOptions["harness"], profile: string | undefined): KeyPath[] {
  const block = harness === undefined ? [] : [[harnessBlockKey(canonicalHarnessName(harness))]]
  const places: KeyPath[] = [[], ...block]
  return profile === undefined ? places : [...places, ...places.map((place) => ["profiles", profile, ...place])]
}

/**
 * The view one harness reads, with the limits of the user's own files kept. Every reader that merges the layers itself
 * goes through here: merging them again would bring back what a project may not lift.
 */
export function resolveLimitedOmoConfigView(options: ResolveLimitedOmoConfigViewOptions): LimitedOmoConfigView {
  const { layers, harness, profile, ...limits } = options
  const view = (from: readonly OmoConfigRawLayer[]) =>
    resolveOmoConfigView({
      config: mergeLayers(from),
      ...(harness === undefined ? {} : { harness }),
      ...(profile === undefined ? {} : { profile }),
    })
  const resolved = view(layers)
  const own = view(layers.filter((layer) => layer.source.scope === "user")).config
  const config = keepUserLimits(own, resolved.config, limits)
  const capped = cappedPaths(resolved.config).filter(
    (path) => !isDeepStrictEqual(valueAt(resolved.config, path), valueAt(config, path)),
  )
  const lifted = [...liftedPaths(resolved.config, config), ...capped]
  const prefixes = viewPrefixes(harness, resolved.profile)
  const reason = "it would lift a limit in your own settings"
  const ignored = layers.flatMap(({ config: file, source }): OmoConfigDiagnostic[] => {
    if (source.scope === "user") return []
    const issuePaths = lifted.flatMap((path) =>
      prefixes.flatMap((prefix) => {
        const value = valueAt(file, [...prefix, ...path])
        return value === undefined || !isLifted(value, valueAt(config, path)) ? [] : [[...prefix, ...path].join(".")]
      }),
    )
    if (issuePaths.length === 0) return []
    return [
      {
        kind: "invalid-value",
        message: `${issuePaths.join(", ")} ignored in ${source.path}: ${reason}`,
        path: source.path,
        issuePaths,
        reason,
      },
    ]
  })
  return { ...resolved, config, own, ignored }
}
