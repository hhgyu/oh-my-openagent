import { resolveModelPipeline } from "../../shared"
import { readConnectedProvidersCache } from "../../shared/connected-providers-cache"
import { transformModelForProvider } from "../../shared/provider-model-id-transform"

export function applyModelResolution(input: {
  uiSelectedModel?: string
  userModel?: string
  requirement?: { fallbackChain?: { providers: string[]; model: string; variant?: string }[] }
  availableModels: Set<string>
  systemDefaultModel?: string
}) {
  const { uiSelectedModel, userModel, requirement, availableModels, systemDefaultModel } = input
  return resolveModelPipeline({
    intent: { uiSelectedModel, userModel },
    constraints: { availableModels },
    policy: { fallbackChain: requirement?.fallbackChain, systemDefaultModel },
  })
}

export function getFirstFallbackModel(
  requirement?: {
    fallbackChain?: { providers: string[]; model: string; variant?: string }[]
  },
  availableModels: Set<string> = new Set(),
) {
  const chain = (requirement?.fallbackChain ?? []).filter((entry) => entry.providers.length > 0)
  const listed = new Set([...availableModels].map((model) => model.split("/")[0]))
  const connected = new Set(readConnectedProvidersCache() ?? [])
  for (const entry of chain) {
    const provider =
      entry.providers.find((candidate) => listed.has(candidate)) ??
      entry.providers.find((candidate) => connected.has(candidate))
    if (provider !== undefined) return toFallbackModel(entry, provider)
  }
  // Nothing in the chain is known to be connected: keep the agent registered on its first choice.
  const first = chain[0]
  return first === undefined ? undefined : toFallbackModel(first, first.providers[0])
}

function toFallbackModel(entry: { model: string; variant?: string }, provider: string) {
  return {
    model: `${provider}/${transformModelForProvider(provider, entry.model)}`,
    provenance: "provider-fallback" as const,
    variant: entry.variant,
  }
}
