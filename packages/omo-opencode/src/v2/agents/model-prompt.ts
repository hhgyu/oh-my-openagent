// Native's model calibration for the OmO role agents (V1 `agents/native-model-prompt.ts`): every model request rebuilds
// the agent's registered prompt as the Senpi core for the request's model followed by the role. The host builds the
// system prompt from the agent config on every request, so the `context` hook sees the model that will serve it.
// - only an agent registered with its stock prompt is rebuilt, and only the system part that starts with that prompt;
//   a user `prompt` override stays as written, and `prompt_append` stays after the rebuilt text;
// - the core's tool inventory is the request's own tools; a later hook that narrows the tools (an owned task child)
//   calls `refreshAgentModelPrompt` so the inventory follows the narrowed set;
// - the refusal rule is stated once: by the core when it states it, else by the role (V1 #14186);
// - Hephaestus on a preset that is the whole deep-work prompt (`gpt-6.2`) gets the core alone (V1 #14186);
// - explore, librarian and multimodal-looker keep their roles without a core, as in V1.
import type { Registration } from "@opencode/plugin/promise/registration"
import type { SessionContext, SessionDomain } from "@opencode/plugin/promise/session"
import { REFUSAL_IS_FINAL_RULE, withoutRefusalRule } from "../../agents/refusal-rule"
import { createPromptPresetPort, type PromptOptions, type PromptPresetPort } from "../host/prompt-preset"
import { AGENT_DEFINITIONS, type AgentId } from "./definitions"

const CORE_AGENTS: ReadonlySet<string> = new Set<AgentId>([
  "sisyphus",
  "hephaestus",
  "atlas",
  "sisyphus-junior",
  "prometheus",
  "oracle",
  "metis",
  "momus",
])
const STANDALONE_HEPHAESTUS_PRESETS: ReadonlySet<string> = new Set(["gpt-6.2"])
const NATIVE_TOOL_NAMES: Readonly<Record<string, string>> = { question: "ask_user_question", shell: "bash" }
const MARK = "omo.agent-model-prompt"

type Mark = { readonly agent: string; readonly source: string }

export interface AgentModelPromptOptions {
  readonly presets?: () => Promise<PromptPresetPort>
  /** Built-in agents the current agent registration left on their stock prompt. */
  readonly stock: ReadonlySet<string>
}

function promptOptions(tools: SessionContext["tools"]): PromptOptions {
  const names = Object.keys(tools)
  return {
    cwd: "",
    selectedTools: names.map((name) => NATIVE_TOOL_NAMES[name] ?? name),
    toolSnippets: Object.fromEntries(
      names.map((name) => [NATIVE_TOOL_NAMES[name] ?? name, (tools[name]?.description ?? "").split("\n")[0] ?? ""]),
    ),
    promptGuidelines: [],
    contextFiles: [],
    skills: [],
    surface: "terminal",
    appName: "OmO",
  }
}

function adaptCore(core: string, tools: readonly string[]): string {
  const adapted = core
    .replaceAll(/\bask_user_question\b/g, "question")
    .replaceAll(" (waitForAnswer true when the next step depends on the answer)", "")
  return tools.includes("shell") && !tools.includes("bash") ? adapted.replaceAll("`bash`", "`shell`") : adapted
}

function compose(presets: PromptPresetPort, context: SessionContext, role: string, source: string): string {
  const options = promptOptions(context.tools)
  const identity = { provider: String(context.model.providerID), id: String(context.model.id) }
  const preset = presets.resolvePreset(identity, { promptPreset: "auto" }, options)
  const core = adaptCore(preset?.prompt ?? presets.buildDynamicSystemPrompt(options), Object.keys(context.tools))
  const standalone =
    context.agent === "hephaestus" && preset !== undefined && STANDALONE_HEPHAESTUS_PRESETS.has(preset.name)
  const framedRole = core.includes(REFUSAL_IS_FINAL_RULE) ? withoutRefusalRule(role) : role
  return (standalone ? core : `${core}\n\n${framedRole}`) + source.slice(role.length)
}

// One renderer per live plugin instance (the host runs one per directory); a refresh only reads the tagged part and
// the presets, so any live renderer serves it.
const renderers = new Set<(context: SessionContext) => void>()

/** Rebuilds the tagged agent prompt from the tools the context carries now; a no-op without one. */
export function refreshAgentModelPrompt(context: SessionContext): void {
  const [render] = renderers
  render?.(context)
}

export async function registerAgentModelPrompts(
  session: Pick<SessionDomain, "hook">,
  options: AgentModelPromptOptions,
): Promise<Registration> {
  const presets = await (options.presets ?? createPromptPresetPort)()
  const roles = new Map(
    AGENT_DEFINITIONS.filter((definition) => CORE_AGENTS.has(definition.id)).map((d) => [d.id, d.system] as const),
  )
  const render = (context: SessionContext) => {
    const role = roles.get(context.agent)
    if (role === undefined) return
    const tagged = context.system.findIndex((part) => part.metadata?.[MARK] !== undefined)
    if (tagged >= 0) {
      const part = context.system[tagged]
      const mark = part?.metadata?.[MARK] as Mark | undefined
      if (part?.type !== "text" || mark?.agent !== context.agent) return
      context.system[tagged] = { ...part, text: compose(presets, context, role, mark.source) }
      return
    }
    if (!options.stock.has(context.agent)) return
    const index = context.system.findIndex(
      (part) => part.type === "text" && (part.text === role || part.text.startsWith(`${role}\n\n`)),
    )
    const part = context.system[index]
    if (part === undefined || part.type !== "text") return
    const mark: Mark = { agent: context.agent, source: part.text }
    context.system[index] = {
      ...part,
      text: compose(presets, context, role, part.text),
      metadata: { ...part.metadata, [MARK]: mark },
    }
  }
  const registration = await session.hook("context", render)
  renderers.add(render)
  return {
    dispose: async () => {
      renderers.delete(render)
      await registration.dispose()
    },
  }
}
