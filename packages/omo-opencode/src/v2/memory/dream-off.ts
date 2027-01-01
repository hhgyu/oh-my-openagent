// Off means off for a dream that has already begun (port of omo-senpi `worker/runner.ts` `automaticDream`):
// the setting is read again before a reserved dream starts and before anything of a finished one is published.

import type { ReservedRun } from "@oh-my-opencode/memory-core"
import {
  isDreamSettingUnreadable,
  resolveDreamTriggerSettings,
  type LoadedDreamConfig,
} from "@oh-my-opencode/memory-core/dream-gates"
import type { OmoConfig } from "@oh-my-opencode/omo-config-core"
import type { BoundMemorySession } from "./binding"

export type ReadDreamConfig = (cwd: string) => LoadedDreamConfig & { readonly config: OmoConfig }

/** `"hold"`: the setting cannot be read, so nothing is published and a run not yet started stays queued. */
export type DreamStop = false | "off" | "hold"

export function dreamStop(
  readConfig: ReadDreamConfig | undefined,
  bound: BoundMemorySession,
  request: ReservedRun["request"],
  warn: (message: string, details?: Record<string, unknown>) => void,
): DreamStop {
  if (readConfig === undefined || request.trigger !== "dream" || request.origin === "manual") return false
  try {
    const loaded = readConfig(bound.directory)
    if (!isDreamSettingUnreadable(loaded)) {
      return resolveDreamTriggerSettings(loaded.config.memory ?? bound.settings, bound.identity).enabled ? false : "off"
    }
  } catch (error) {
    warn("Could not read the dream setting", { error: error instanceof Error ? error.message : String(error) })
  }
  return "hold"
}

export function describeDreamStop(stop: Exclude<DreamStop, false>): string {
  return stop === "off"
    ? "Discarded an unfinished automatic dream because memory.dream.enabled is false"
    : "Memory work is on hold. Check your omo.json or omo.jsonc file and memory.dream.enabled."
}
