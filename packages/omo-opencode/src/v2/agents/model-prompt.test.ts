import { describe, expect, test } from "bun:test"
import type { SessionContext, SessionDomain } from "@opencode/plugin/promise/session"
import { createPromptPresetPort } from "../host/prompt-preset"
import { AGENT_DEFINITIONS } from "./definitions"
import { registerAgentModelPrompts } from "./model-prompt"

type ContextHook = (context: SessionContext) => void | Promise<void>

async function setup() {
  let hook: ContextHook | undefined
  const session = {
    hook: async (name: string, callback: ContextHook) => {
      if (name === "context") hook = callback
      return { dispose: async () => void (hook = undefined) }
    },
  } as unknown as Pick<SessionDomain, "hook">
  const registration = await registerAgentModelPrompts(session)
  const presets = await createPromptPresetPort()
  const role = (id: string) => AGENT_DEFINITIONS.find((definition) => definition.id === id)?.system ?? ""
  const run = async (
    agent: string,
    model: { providerID: string; id: string },
    system: string,
    tools = ["read", "shell"],
  ) => {
    const context = {
      sessionID: "ses_a",
      agent,
      model,
      system: [{ type: "text", text: system }],
      messages: [],
      options: {},
      tools: Object.fromEntries(tools.map((name) => [name, { description: name, input: {} }])),
    } as unknown as SessionContext
    await hook?.(context)
    const part = context.system[0]
    return part?.type === "text" ? part.text : ""
  }
  const core = (id: string, tools = ["read", "bash"]) =>
    presets.resolvePreset(
      { provider: "openai", id },
      { promptPreset: "auto" },
      {
        cwd: "",
        selectedTools: tools,
        toolSnippets: {},
        promptGuidelines: [],
        contextFiles: [],
        skills: [],
        surface: "terminal",
        appName: "OmO",
      },
    )?.prompt ?? ""
  return { registration, run, role, core, isRegistered: () => hook !== undefined }
}

const onHost = (core: string, shell = true) => {
  const named = core
    .replaceAll("ask_user_question", "question")
    .replaceAll(" (waitForAnswer true when the next step depends on the answer)", "")
  return shell ? named.replaceAll("`bash`", "`shell`") : named
}

describe("V2 agent model prompts", () => {
  test("#given Hephaestus on gpt-6.2-sol #when a request is built #then its prompt is the Senpi gpt-6.2 core alone, with `bash` named as the host's `shell`", async () => {
    // given
    const { run, role, core } = await setup()

    // when
    const prompt = await run("hephaestus", { providerID: "openai", id: "gpt-6.2-sol" }, role("hephaestus"))

    // then
    expect(core("gpt-6.2-sol").length).toBeGreaterThan(0)
    expect(prompt).toBe(onHost(core("gpt-6.2-sol")))
  })

  test("#given Hephaestus switched to a model whose preset does not stand alone #when a request is built #then the core is followed by the role", async () => {
    // given
    const { run, role, core } = await setup()

    // when
    const prompt = await run("hephaestus", { providerID: "openai", id: "gpt-6-astra" }, role("hephaestus"))

    // then
    expect(prompt).toBe(`${onHost(core("gpt-6-astra"))}\n\n${role("hephaestus")}`)
  })

  test("#given Sisyphus with a prompt_append #when a request is built on a Claude model #then the Claude core precedes the role and the append stays after it", async () => {
    // given
    const { run, role, core } = await setup()

    // when
    const prompt = await run(
      "sisyphus",
      { providerID: "anthropic", id: "claude-opus-5-5" },
      `${role("sisyphus")}\n\nuser append`,
      ["read", "bash"],
    )

    // then
    expect(prompt).toBe(`${onHost(core("claude-opus-5-5"), false)}\n\n${role("sisyphus")}\n\nuser append`)
  })

  test("#given explore, a user prompt override, and an agent outside OmO #when requests are built #then their prompts are left as registered", async () => {
    // given
    const { run, role } = await setup()
    const model = { providerID: "openai", id: "gpt-6.2-sol" }

    // when
    const explore = await run("explore", model, role("explore"))
    const overridden = await run("sisyphus", model, "custom system")
    const foreign = await run("build", model, role("hephaestus"))

    // then
    expect([explore, overridden, foreign]).toEqual([role("explore"), "custom system", role("hephaestus")])
  })

  test("#given a model without a Senpi preset #when Atlas's request is built #then the Senpi dynamic prompt is the core before the role", async () => {
    // given
    const { run, role } = await setup()
    const presets = await createPromptPresetPort()
    const dynamic = presets.buildDynamicSystemPrompt({
      cwd: "",
      selectedTools: ["read"],
      toolSnippets: {},
      promptGuidelines: [],
      contextFiles: [],
      skills: [],
      surface: "terminal",
      appName: "OmO",
    })

    // when
    const prompt = await run("atlas", { providerID: "local", id: "qa-model" }, role("atlas"), ["read"])

    // then
    expect(prompt).toBe(`${onHost(dynamic, false)}\n\n${role("atlas")}`)
  })

  test("#given the registration #when it is disposed #then the context hook is removed", async () => {
    // given
    const { registration, isRegistered } = await setup()

    // when
    await registration.dispose()

    // then
    expect(isRegistered()).toBe(false)
  })
})
