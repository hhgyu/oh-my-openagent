import { afterEach, describe, expect, test } from "bun:test"
import type { SessionContext, SessionDomain } from "@opencode/plugin/promise/session"
import { REFUSAL_IS_FINAL_RULE, withoutRefusalRule } from "../../agents/refusal-rule"
import { createPromptPresetPort } from "../host/prompt-preset"
import { AGENT_DEFINITIONS } from "./definitions"
import { refreshAgentModelPrompt, registerAgentModelPrompts } from "./model-prompt"

type ContextHook = (context: SessionContext) => void | Promise<void>
type Tools = Record<string, string>

const TOOLS: Tools = { read: "Read a file from disk.\nMore detail.", shell: "Run a shell command." }

const live: { dispose(): Promise<void> }[] = []
afterEach(async () => {
  for (const registration of live.splice(0)) await registration.dispose()
})

async function setup(stock: Set<string> = new Set(AGENT_DEFINITIONS.map((definition) => definition.id))) {
  let hook: ContextHook | undefined
  const session = {
    hook: async (name: string, callback: ContextHook) => {
      if (name === "context") hook = callback
      return { dispose: async () => void (hook = undefined) }
    },
  } as unknown as Pick<SessionDomain, "hook">
  const registration = await registerAgentModelPrompts(session, { stock })
  live.push(registration)
  const presets = await createPromptPresetPort()
  const role = (id: string) => AGENT_DEFINITIONS.find((definition) => definition.id === id)?.system ?? ""
  const context = (agent: string, model: { providerID: string; id: string }, system: string[], tools = TOOLS) =>
    ({
      sessionID: "ses_a",
      agent,
      model,
      system: system.map((text) => ({ type: "text", text })),
      messages: [],
      options: {},
      tools: Object.fromEntries(Object.entries(tools).map(([name, description]) => [name, { description, input: {} }])),
    }) as unknown as SessionContext
  const texts = (value: SessionContext) => value.system.map((part) => (part.type === "text" ? part.text : ""))
  const run = async (agent: string, model: { providerID: string; id: string }, system: string[], tools = TOOLS) => {
    const value = context(agent, model, system, tools)
    await hook?.(value)
    return texts(value)
  }
  const core = (id: string, tools: Tools = TOOLS) => {
    const names = Object.keys(tools)
    const prompt =
      presets.resolvePreset(
        { provider: "qa", id },
        { promptPreset: "auto" },
        {
          cwd: "",
          selectedTools: names,
          toolSnippets: Object.fromEntries(names.map((name) => [name, tools[name]?.split("\n")[0] ?? ""])),
          promptGuidelines: [],
          contextFiles: [],
          skills: [],
          surface: "terminal",
          appName: "OmO",
        },
      )?.prompt ??
      presets.buildDynamicSystemPrompt({
        cwd: "",
        selectedTools: names,
        toolSnippets: Object.fromEntries(names.map((name) => [name, tools[name]?.split("\n")[0] ?? ""])),
        promptGuidelines: [],
        contextFiles: [],
        skills: [],
        surface: "terminal",
        appName: "OmO",
      })
    const prose = (text: string) => {
      const asked =
        names.includes("question") && !names.includes("ask_user_question")
          ? text
              .replaceAll(/(?<![\w-])ask_user_question(?![\w-])/g, "question")
              .replaceAll(" (waitForAnswer true when the next step depends on the answer)", "")
          : text
      return names.includes("shell") ? asked.replaceAll("`bash`", "`shell`") : asked
    }
    const start = prompt.indexOf("Available Tools")
    if (start < 0) return prose(prompt)
    const end = prompt.indexOf("\n## ", start)
    return prose(prompt.slice(0, start)) + prompt.slice(start, end) + prose(prompt.slice(end))
  }
  const framed = (coreText: string, roleText: string) =>
    `${coreText}\n\n${coreText.includes(REFUSAL_IS_FINAL_RULE) ? withoutRefusalRule(roleText) : roleText}`
  return {
    registration,
    run,
    context,
    texts,
    role,
    core,
    framed,
    isRegistered: () => hook !== undefined,
    hook: () => hook,
  }
}

const occurrences = (text: string, needle: string) => text.split(needle).length - 1

describe("V2 agent model prompts", () => {
  test("#given Hephaestus on gpt-6.2-sol #when a request is built #then its prompt is the Senpi gpt-6.2 core alone, with the refusal rule once", async () => {
    // given
    const { run, role, core } = await setup()

    // when
    const [prompt] = await run("hephaestus", { providerID: "openai", id: "gpt-6.2-sol" }, [role("hephaestus")])

    // then
    expect(prompt).toBe(core("gpt-6.2-sol"))
    expect(occurrences(prompt ?? "", REFUSAL_IS_FINAL_RULE)).toBe(1)
  })

  test("#given Hephaestus switched to a model whose preset does not stand alone #when a request is built #then the core is followed by the role and the refusal rule appears once", async () => {
    // given
    const { run, role, core, framed } = await setup()

    // when
    const [prompt] = await run("hephaestus", { providerID: "openai", id: "gpt-6-astra" }, [role("hephaestus")])

    // then
    expect(prompt).toBe(framed(core("gpt-6-astra"), role("hephaestus")))
    expect(occurrences(prompt ?? "", REFUSAL_IS_FINAL_RULE)).toBe(1)
  })

  test("#given Sisyphus with a prompt_append on a Claude model #when a request is built #then the core lists the request's tools, the role keeps the refusal rule, and the append stays last", async () => {
    // given
    const { run, role, core, framed } = await setup()

    // when
    const [prompt] = await run("sisyphus", { providerID: "anthropic", id: "claude-opus-5-5" }, [
      `${role("sisyphus")}\n\nuser append`,
    ])

    // then
    expect(prompt).toBe(`${framed(core("claude-opus-5-5"), role("sisyphus"))}\n\nuser append`)
    expect(prompt).toContain("- read: Read a file from disk.")
    expect(prompt).toContain("- shell: Run a shell command.")
    expect(prompt).not.toContain("- bash:")
    expect(occurrences(prompt ?? "", REFUSAL_IS_FINAL_RULE)).toBe(1)
  })

  test("#given host tool ids that look like the Native question alias #when the core is rendered #then every inventory entry is one of the request's own tools", async () => {
    // given
    const { run, role, core, framed } = await setup()
    const model = { providerID: "anthropic", id: "claude-opus-5-5" }
    const listed = (text: string) => {
      const start = text.indexOf("Available Tools")
      const end = text.indexOf("\n## ", start)
      return [...text.slice(start, end).matchAll(/^- ([\w.-]+):/gm)].map((match) => match[1])
    }
    const plugin = {
      question: "Ask the user.",
      shell: "Run a shell command.",
      "plugin-ask_user_question": "Ask via a plugin.",
    }
    const legacy = { ask_user_question: "Ask the user.", read: "Read a file." }

    // when
    const [withPlugin] = await run("sisyphus", model, [role("sisyphus")], plugin)
    const [withLegacy] = await run("sisyphus", model, [role("sisyphus")], legacy)

    // then
    expect(listed(withPlugin ?? "").sort()).toEqual(Object.keys(plugin).sort())
    expect(listed(withLegacy ?? "").sort()).toEqual(Object.keys(legacy).sort())
    expect(withPlugin).toBe(framed(core("claude-opus-5-5", plugin), role("sisyphus")))
    expect(withLegacy).toBe(framed(core("claude-opus-5-5", legacy), role("sisyphus")))
    expect(withPlugin).not.toContain("waitForAnswer")
    expect(withLegacy).toContain("ask_user_question")
  })

  test("#given a later hook narrows an owned child's tools #when it refreshes the agent prompt #then the core's inventory follows the narrowed tools", async () => {
    // given
    const { context, texts, role, core, framed, hook } = await setup()
    const value = context("sisyphus", { providerID: "anthropic", id: "claude-opus-5-5" }, [role("sisyphus")])
    await hook()?.(value)
    delete value.tools["shell"]

    // when
    refreshAgentModelPrompt(value)

    // then
    expect(texts(value)).toEqual([framed(core("claude-opus-5-5", { read: TOOLS["read"] ?? "" }), role("sisyphus"))])
  })

  test("#given explore, a prompt override that quotes the stock role, a second system part carrying the role, and a non-OmO agent #when requests are built #then none of them is rewritten", async () => {
    // given
    const stock = new Set(AGENT_DEFINITIONS.map((definition) => definition.id))
    stock.delete("sisyphus")
    const { run, role } = await setup(stock)
    const model = { providerID: "openai", id: "gpt-6.2-sol" }

    // when
    const explore = await run("explore", model, [role("explore")])
    const overridden = await run("sisyphus", model, [`${role("sisyphus")}\n\nmy own rules`])
    const quoted = await run("atlas", model, ["instructions", `Notes: ${role("atlas")}`])
    const foreign = await run("build", model, [role("hephaestus")])

    // then
    expect(explore).toEqual([role("explore")])
    expect(overridden).toEqual([`${role("sisyphus")}\n\nmy own rules`])
    expect(quoted).toEqual(["instructions", `Notes: ${role("atlas")}`])
    expect(foreign).toEqual([role("hephaestus")])
  })

  test("#given a model without a Senpi preset #when Atlas's request is built #then the Senpi dynamic prompt is the core before the role", async () => {
    // given
    const { run, role, core, framed } = await setup()

    // when
    const [prompt] = await run("atlas", { providerID: "local", id: "qa-model" }, [role("atlas")])

    // then
    expect(prompt).toBe(framed(core("qa-model"), role("atlas")))
  })

  test("#given two plugin instances #when the newer one is disposed #then a refresh still rebuilds through the live one", async () => {
    // given
    const older = await setup()
    const newer = await setup()
    const value = older.context("sisyphus", { providerID: "anthropic", id: "claude-opus-5-5" }, [
      older.role("sisyphus"),
    ])
    await older.hook()?.(value)
    delete value.tools["shell"]
    await newer.registration.dispose()

    // when
    refreshAgentModelPrompt(value)

    // then
    expect(older.texts(value)).toEqual([
      older.framed(older.core("claude-opus-5-5", { read: TOOLS["read"] ?? "" }), older.role("sisyphus")),
    ])
  })

  test("#given an untagged stock prompt and a part another registration tagged #when a live registration refreshes them #then neither is rewritten", async () => {
    // given
    const disabled = await setup(new Set())
    const enabled = await setup()
    const model = { providerID: "anthropic", id: "claude-opus-5-5" }
    const untagged = enabled.context("sisyphus", model, [enabled.role("sisyphus")])
    const foreign = disabled.context("sisyphus", model, [enabled.role("sisyphus")])
    foreign.system[0] = {
      type: "text",
      text: "rebuilt elsewhere",
      metadata: { "omo.agent-model-prompt": { agent: "sisyphus", source: enabled.role("sisyphus"), owner: "other" } },
    }

    // when
    refreshAgentModelPrompt(untagged)
    refreshAgentModelPrompt(foreign)
    await enabled.hook()?.(foreign)

    // then
    expect(enabled.texts(untagged)).toEqual([enabled.role("sisyphus")])
    expect(enabled.texts(foreign)).toEqual(["rebuilt elsewhere"])
  })

  test("#given the registration #when it is disposed #then the context hook is removed and refresh is a no-op", async () => {
    // given
    const { registration, isRegistered, context, texts, role } = await setup()
    const value = context("sisyphus", { providerID: "anthropic", id: "claude-opus-5-5" }, [role("sisyphus")])

    // when
    await registration.dispose()
    refreshAgentModelPrompt(value)

    // then
    expect(isRegistered()).toBe(false)
    expect(texts(value)).toEqual([role("sisyphus")])
  })
})
