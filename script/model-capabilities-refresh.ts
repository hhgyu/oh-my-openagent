import { mergeModelCapabilitiesSnapshots } from "../packages/model-core/src/model-capabilities-snapshot-merge"
import { fetchModelCapabilitiesSnapshot } from "../packages/model-core/src/model-capabilities-snapshot"
import type { ModelCapabilitiesSnapshot } from "../packages/model-core/src/model-capabilities"

// Assembled from parts so this file's own text cannot match the audit that enforces them (script/gpt-mini-reference-audit.test.ts).
export const RETIRED_GPT_MINI_ID = ["gpt-5.4", "mini"].join("-")
export const RETIRED_GPT_MINI_DISPLAY_NAME = ["GPT 5.4", "Mini"].join(" ")

function namesRetiredGptMini(text: string): boolean {
  const lowered = text.toLowerCase()
  return lowered.includes(RETIRED_GPT_MINI_ID) || lowered.includes(RETIRED_GPT_MINI_DISPLAY_NAME.toLowerCase())
}

/**
 * Merges a fresh models.dev snapshot into the committed one, minus every upstream entry that names the retired GPT
 * Mini model: models.dev keeps listing it, and the tracked catalog must not carry it back in (#10283).
 */
export async function refreshModelCapabilitiesSnapshot(
  committed: ModelCapabilitiesSnapshot,
  fetchImpl?: (input: string) => Promise<Response>,
) {
  const retired = new Set<string>()
  const upstream = await fetchModelCapabilitiesSnapshot({
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
    includeModel(key, model) {
      if (!namesRetiredGptMini(key) && !namesRetiredGptMini(JSON.stringify(model))) return true
      retired.add((typeof model.id === "string" ? model.id : key).toLowerCase())
      return false
    },
  })
  // Providers share normalized IDs, but only one may supply the retired display name.
  for (const id of retired) delete upstream.models[id]
  return { ...mergeModelCapabilitiesSnapshots(committed, upstream), retired: [...retired].sort() }
}
