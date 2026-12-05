// Native's model calibration for the OmO role agents (V1 `agents/native-model-prompt.ts`): every model request rebuilds
// the agent's registered prompt as the Senpi core for the request's model followed by the role. The host builds the
// system prompt from the agent config on every request, so the `context` hook sees the model that will serve it.
// - the part that carries the built-in definition text is rewritten; a user `prompt` override does not carry it and
//   stays as written, and `prompt_append` stays after the rewritten text;
// - Hephaestus on a preset that is the whole deep-work prompt (`gpt-6.2`) gets the core alone (V1 #14186);
// - explore, librarian and multimodal-looker keep their roles without a core, as in V1.
import type { Registration } from "@opencode/plugin/promise/registration"
import type { SessionContext, SessionDomain } from "@opencode/plugin/promise/session"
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

export interface AgentModelPromptOptions {
  readonly presets?: () => Promise<PromptPresetPort>
}

function promptOptions(tools: readonly string[]): PromptOptions {
  return {
    cwd: "",
    selectedTools: tools.map((name) => NATIVE_TOOL_NAMES[name] ?? name),
    toolSnippets: {},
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

export function composeAgentModelPrompt(
  presets: PromptPresetPort,
  agent: string,
  role: string,
  model: SessionContext["model"],
  tools: readonly string[],
): string {
  const options = promptOptions(tools)
  const identity = { provider: String(model.providerID), id: String(model.id) }
  const preset = presets.resolvePreset(identity, { promptPreset: "auto" }, options)
  const core = adaptCore(preset?.prompt ?? presets.buildDynamicSystemPrompt(options), tools)
  const standalone = agent === "hephaestus" && preset !== undefined && STANDALONE_HEPHAESTUS_PRESETS.has(preset.name)
  return standalone ? core : `${core}\n\n${role}`
}

export async function registerAgentModelPrompts(
  session: Pick<SessionDomain, "hook">,
  options: AgentModelPromptOptions = {},
): Promise<Registration> {
  const presets = await (options.presets ?? createPromptPresetPort)()
  const roles = new Map(
    AGENT_DEFINITIONS.filter((definition) => CORE_AGENTS.has(definition.id)).map((d) => [d.id, d.system] as const),
  )
  return session.hook("context", (context) => {
    const role = roles.get(context.agent)
    if (role === undefined) return
    const index = context.system.findIndex((entry) => entry.type === "text" && entry.text.includes(role))
    const part = context.system[index]
    if (part === undefined || part.type !== "text") return
    const prompt = composeAgentModelPrompt(presets, context.agent, role, context.model, Object.keys(context.tools))
    context.system[index] = { ...part, text: part.text.replace(role, () => prompt) }
  })
}
