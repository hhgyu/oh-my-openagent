// Native's model calibration for the OmO role agents (V1 `agents/native-model-prompt.ts`): every model request rebuilds
// the agent's registered prompt as the Senpi core for the request's model followed by the role. The host builds the
// system prompt from the agent config on every request, so the `context` hook sees the model that will serve it.
// - only an agent registered with its stock prompt is rebuilt, and only the system part that starts with that prompt;
//   a user `prompt` override stays as written, and `prompt_append` stays after the rebuilt text;
// - the hook is registered after every other context hook, so the core's inventory lists the request's final tools under
//   their host names; a per-child hook that narrows tools later (an owned task child) calls `refreshAgentModelPrompt`,
//   which rebuilds only a part the same registration tagged;
// - the refusal rule is stated once: by the core when it states it, else by the role (V1 #14186);
// - Hephaestus on a preset that is the whole deep-work prompt (`gpt-6.2`) gets the core alone (V1 #14186);
// - explore, librarian and multimodal-looker keep their roles without a core, as in V1.
import { randomUUID } from "node:crypto"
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
const MARK = "omo.agent-model-prompt"

type Mark = { readonly agent: string; readonly source: string; readonly owner: string }

export interface AgentModelPromptOptions {
  readonly presets?: () => Promise<PromptPresetPort>
  /** Built-in agents the current agent registration left on their stock prompt. */
  readonly stock: ReadonlySet<string>
}

function promptOptions(tools: SessionContext["tools"]): PromptOptions {
  const names = Object.keys(tools)
  return {
    cwd: "",
    selectedTools: names,
    toolSnippets: Object.fromEntries(
      names.map((name) => [name, (tools[name]?.description ?? "").split("\n")[0] ?? ""]),
    ),
    promptGuidelines: [],
    contextFiles: [],
    skills: [],
    surface: "terminal",
    appName: "OmO",
  }
}

// Native tool names in the core's prose are renamed to the host's; the rendered inventory already carries the request's
// own tool names, so its lines are left exactly as rendered.
function adaptProse(prose: string, tools: readonly string[]): string {
  let adapted = prose
  if (tools.includes("question") && !tools.includes("ask_user_question"))
    adapted = adapted
      .replaceAll(/(?<![\w-])ask_user_question(?![\w-])/g, "question")
      .replaceAll(" (waitForAnswer true when the next step depends on the answer)", "")
  if (tools.includes("shell") && !tools.includes("bash")) adapted = adapted.replaceAll("`bash`", "`shell`")
  return adapted
}

function adaptCore(core: string, tools: readonly string[]): string {
  const start = core.indexOf("Available Tools")
  if (start < 0) return adaptProse(core, tools)
  const next = core.indexOf("\n## ", start)
  const end = next < 0 ? core.length : next
  return adaptProse(core.slice(0, start), tools) + core.slice(start, end) + adaptProse(core.slice(end), tools)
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

// The host runs one plugin instance per directory; a tagged part names the registration that rebuilt it, and only that
// live registration rebuilds it again.
const rebuilders = new Map<string, (context: SessionContext) => void>()

/** Rebuilds an agent prompt this plugin already tagged from the tools the context carries now; a no-op otherwise. */
export function refreshAgentModelPrompt(context: SessionContext): void {
  const mark = context.system.find((part) => part.metadata?.[MARK] !== undefined)?.metadata?.[MARK] as Mark | undefined
  if (mark !== undefined) rebuilders.get(mark.owner)?.(context)
}

export async function registerAgentModelPrompts(
  session: Pick<SessionDomain, "hook">,
  options: AgentModelPromptOptions,
): Promise<Registration> {
  const presets = await (options.presets ?? createPromptPresetPort)()
  const roles = new Map(
    AGENT_DEFINITIONS.filter((definition) => CORE_AGENTS.has(definition.id)).map((d) => [d.id, d.system] as const),
  )
  const owner = randomUUID()
  const rebuild = (context: SessionContext): boolean => {
    const role = roles.get(context.agent)
    const tagged = context.system.findIndex((part) => part.metadata?.[MARK] !== undefined)
    if (role === undefined || tagged < 0) return tagged >= 0
    const part = context.system[tagged]
    const mark = part?.metadata?.[MARK] as Mark | undefined
    if (part?.type === "text" && mark?.agent === context.agent && mark.owner === owner)
      context.system[tagged] = { ...part, text: compose(presets, context, role, mark.source) }
    return true
  }
  const render = (context: SessionContext) => {
    const role = roles.get(context.agent)
    if (role === undefined || rebuild(context) || !options.stock.has(context.agent)) return
    const index = context.system.findIndex(
      (part) => part.type === "text" && (part.text === role || part.text.startsWith(`${role}\n\n`)),
    )
    const part = context.system[index]
    if (part === undefined || part.type !== "text") return
    const mark: Mark = { agent: context.agent, source: part.text, owner }
    context.system[index] = {
      ...part,
      text: compose(presets, context, role, part.text),
      metadata: { ...part.metadata, [MARK]: mark },
    }
  }
  const registration = await session.hook("context", render)
  rebuilders.set(owner, (context) => void rebuild(context))
  return {
    dispose: async () => {
      rebuilders.delete(owner)
      await registration.dispose()
    },
  }
}
