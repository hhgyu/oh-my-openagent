import type { Context } from "@opencode/plugin/tui/context"
import { createElement, insert, setProp } from "@opentui/solid"

export type UsageFooterLabels = {
  readonly model?: string
  readonly provider?: string
}

type UsageFooterSession = {
  readonly model?: {
    readonly id: string
    readonly providerID: string
  }
  readonly tokens: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cache: {
      readonly read: number
      readonly write: number
    }
  }
  readonly location?: {
    readonly directory: string
  }
}

export function usageFooterLines(
  info: UsageFooterSession | undefined,
  labels: UsageFooterLabels = {},
): readonly string[] {
  if (info === undefined || info.model === undefined) return []
  const model = nonEmpty(labels.model) ?? nonEmpty(info.model.id)
  const provider = nonEmpty(labels.provider) ?? nonEmpty(info.model.providerID)
  if (model === undefined || provider === undefined) return []
  const tokens = info.tokens
  const used = tokens.input + tokens.output + tokens.reasoning
  const cache = tokens.cache.read
  const tokenLine = cache > 0 ? `${formatNumber(used)} tok · cache ${formatNumber(cache)}` : `${formatNumber(used)} tok`
  return [`${model} (${provider})`, tokenLine]
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 ? undefined : value
}

function formatNumber(value: number): string {
  return value.toLocaleString("en-US")
}

type LabelSource = {
  readonly data: {
    readonly location: {
      readonly model: Pick<Context["data"]["location"]["model"], "list">
      readonly provider: Pick<Context["data"]["location"]["provider"], "list">
    }
  }
}

function listOrEmpty<Value>(kind: string, list: () => readonly Value[] | undefined): readonly Value[] {
  try {
    return list() ?? []
  } catch (error) {
    console.warn(`[oh-my-openagent/v2] ${kind} names unavailable for the usage footer`, String(error))
    return []
  }
}

export function sessionLabels(context: LabelSource, info: UsageFooterSession | undefined): UsageFooterLabels {
  if (info?.model === undefined) return {}
  const modelID = info.model.id
  const providerID = info.model.providerID
  const models = listOrEmpty("model", () => context.data.location.model.list(info.location))
  const model = models.find((candidate) => candidate.id === modelID && candidate.providerID === providerID)
  const fallbackModel = models.find((candidate) => candidate.modelID === modelID && candidate.providerID === providerID)
  const provider = listOrEmpty("provider", () => context.data.location.provider.list(info.location)).find(
    (candidate) => candidate.id === providerID,
  )
  return { model: (model ?? fallbackModel)?.name, provider: provider?.name }
}

export function registerUsageFooter(context: Context): () => void {
  const [state, update] = context.storage.memory("omo.usage.footer", { initial: { revision: 0 } })
  const bump = () => {
    update((draft) => {
      draft.revision++
    })
  }
  const closeUsage = context.data.on("session.usage.updated", bump)
  const closeModel = context.data.on("session.model.selected", bump)
  let release: () => void
  try {
    release = context.ui.slot({
      append: "sidebar.footer",
      render: (input) => () => {
        // Track the store before any early return so usage/model updates re-render the footer.
        void state.revision
        const info = context.data.session.get(input.sessionID)
        const lines = usageFooterLines(info, sessionLabels(context, info))
        if (lines.length === 0) return undefined
        const box = createElement("box")
        setProp(box, "flexDirection", "column")
        for (const [index, line] of lines.entries()) {
          const text = createElement("text")
          setProp(text, "fg", index === 0 ? context.theme.text.base : context.theme.text.muted)
          insert(text, line)
          insert(box, text)
        }
        return box
      },
    })
  } catch (error) {
    closeUsage()
    closeModel()
    throw error
  }
  return () => {
    try {
      release()
    } finally {
      closeUsage()
      closeModel()
    }
  }
}
