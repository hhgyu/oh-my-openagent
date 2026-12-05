import { describe, expect, it } from "bun:test"

import { usageFooterLines } from "./usage-footer"

function info(
  model: { readonly id: string; readonly providerID: string } | undefined,
  tokens: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cache: { readonly read: number; readonly write: number }
  },
) {
  return { model, tokens }
}

const emptyTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

describe("usage footer lines", () => {
  it("#given a session with a model and no tokens #when formatted #then the model is visible immediately", () => {
    // given
    const session = info({ id: "deepseek-v4.1-flash", providerID: "opencode-go" }, emptyTokens)

    // when
    const lines = usageFooterLines(session)

    // then
    expect(lines).toEqual(["deepseek-v4.1-flash (opencode-go)", "0 tok"])
  })

  it("#given display labels #when formatted #then the labels replace the raw ids", () => {
    // given
    const session = info({ id: "deepseek-v4.1-flash", providerID: "opencode-go" }, emptyTokens)

    // when
    const lines = usageFooterLines(session, { model: "DeepSeek V4.1 Flash", provider: "OpenCode Go" })

    // then
    expect(lines).toEqual(["DeepSeek V4.1 Flash (OpenCode Go)", "0 tok"])
  })

  it("#given input output reasoning and cache reads #when formatted #then new tokens and cache are separate", () => {
    // given
    const session = info(
      { id: "gpt-6.2-sol", providerID: "openai" },
      { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 0 } },
    )

    // when
    const lines = usageFooterLines(session)

    // then
    expect(lines).toEqual(["gpt-6.2-sol (openai)", "125 tok · cache 30"])
  })

  it("#given no model #when formatted #then the footer stays hidden", () => {
    // given
    const session = info(undefined, emptyTokens)

    // when
    const lines = usageFooterLines(session)

    // then
    expect(lines).toEqual([])
  })

  it("#given empty display labels #when formatted #then the raw ids are used", () => {
    // given
    const session = info({ id: "gpt-6.2-sol", providerID: "openai" }, emptyTokens)

    // when
    const lines = usageFooterLines(session, { model: "", provider: "" })

    // then
    expect(lines).toEqual(["gpt-6.2-sol (openai)", "0 tok"])
  })
})
