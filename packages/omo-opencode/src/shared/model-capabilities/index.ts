import {
  getBundledModelCapabilitiesSnapshot,
  getModelCapabilities as getModelCapabilitiesFromCore,
} from "@oh-my-opencode/model-core"
import type { GetModelCapabilitiesInput, ModelCapabilities } from "@oh-my-opencode/model-core"
import * as connectedProvidersCache from "../connected-providers-cache"
import { log } from "../logger"
import { readModelCapabilitiesCache } from "../model-capabilities-cache"
import bundledModelCapabilitiesSnapshotJson from "../../generated/model-capabilities.generated.json"
import { createRefreshedSnapshotReader } from "./refreshed-snapshot"

const readRefreshedSnapshot = createRefreshedSnapshotReader({ readCache: readModelCapabilitiesCache, log })

export function getBundledModelCapabilitiesSnapshotForRuntime() {
  return getBundledModelCapabilitiesSnapshot(bundledModelCapabilitiesSnapshotJson)
}

export function getBundledModelCapabilitiesSnapshotForShared(): ReturnType<
  typeof getBundledModelCapabilitiesSnapshotForRuntime
> {
  return getBundledModelCapabilitiesSnapshotForRuntime()
}

export { getBundledModelCapabilitiesSnapshotForShared as getBundledModelCapabilitiesSnapshot }

export function getModelCapabilities(input: GetModelCapabilitiesInput): ModelCapabilities {
  const bundledSnapshot = input.bundledSnapshot ?? getBundledModelCapabilitiesSnapshotForRuntime()
  return getModelCapabilitiesFromCore({
    ...input,
    runtimeSnapshot: input.runtimeSnapshot ?? readRefreshedSnapshot(bundledSnapshot.generatedAt),
    bundledSnapshot,
    providerCache: input.providerCache ?? connectedProvidersCache,
  })
}
export type {
  GetModelCapabilitiesInput,
  ModelCapabilities,
  ModelCapabilitiesDiagnostics,
  ModelCapabilitiesSnapshot,
  ModelCapabilitiesSnapshotEntry,
} from "@oh-my-opencode/model-core"
