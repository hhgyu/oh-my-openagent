import { describe, expect, test } from "bun:test"

import { getModelCapabilities } from "./model-capabilities"
import {
  buildModelCapabilitiesSnapshotFromModelsDev,
  fetchModelCapabilitiesSnapshot,
} from "./model-capabilities-snapshot"

describe("model-capabilities-snapshot", () => {
  test("builds a normalized snapshot from models.dev provider data", () => {
    const raw = {
      openai: {
        models: {
          "gpt-5.4": {
            id: "gpt-5.4",
            family: "gpt",
            reasoning: true,
            temperature: false,
            tool_call: true,
            modalities: {
              input: ["text", "image"],
              output: ["text"],
            },
            limit: {
              context: 1_050_000,
              output: 128_000,
            },
          },
        },
      },
    }

    const snapshot = buildModelCapabilitiesSnapshotFromModelsDev(raw)

    expect(snapshot.sourceUrl).toBe("https://models.dev/api.json")
    expect(snapshot.models["gpt-5.4"]).toEqual({
      id: "gpt-5.4",
      family: "gpt",
      reasoning: true,
      temperature: false,
      toolCall: true,
      modalities: {
        input: ["text", "image"],
        output: ["text"],
      },
      limit: {
        context: 1_050_000,
        output: 128_000,
      },
    })
  })

  describe("limits of a model that several providers share", () => {
    const entriesFor = (...limits: (Record<string, number> | undefined)[]) =>
      buildModelCapabilitiesSnapshotFromModelsDev(
        Object.fromEntries(
          limits.map((limit, index) => [
            `p${index}`,
            { models: { shared: { id: "shared", ...(limit && { limit }) } } },
          ]),
        ),
      ).models
    const usual = { context: 1_000_000, output: 65_536 }

    test("takes the value that most providers give, whatever their order, and the smaller one of two equally common", () => {
      expect(entriesFor(usual, usual, { context: 1_000_000, output: 1_048_576 })["shared"]?.limit).toEqual(usual)
      expect(
        entriesFor({ context: 400_000, output: 262_144 }, { context: 1_000_000, output: 131_072 })["shared"]?.limit,
      ).toEqual({ context: 400_000, output: 131_072 })
    })

    test("takes an input limit only when most providers have one, also counting those without any limit", () => {
      const withInput = { ...usual, input: 900_000 }
      expect(entriesFor(withInput, undefined, undefined)["shared"]?.limit).toEqual(usual)
      expect(entriesFor(withInput, withInput, usual)["shared"]?.limit).toEqual(withInput)
    })

    test("never allows more output or input than the context holds", () => {
      const limit = entriesFor(
        { context: 65_536, output: 8_192 },
        { context: 65_536, output: 65_536 },
        { output: 131_072 },
        { output: 131_072 },
      )["shared"]?.limit
      expect(limit).toEqual({ context: 65_536, output: 65_536 })
    })

    test("counts a provider once, however many names it has for the model", () => {
      const named = (output: number) => ({ id: "shared", limit: { output } })
      const models = buildModelCapabilitiesSnapshotFromModelsDev({
        one: { models: { "shared-a": named(200), "shared-b": named(200) } },
        two: { models: { shared: named(100) } },
      }).models
      expect(models["shared"]?.limit).toEqual({ output: 100 })
    })

    test("keeps the lower output limit of a single provider, and a qualified name has the limit of the provider it names", () => {
      const models = buildModelCapabilitiesSnapshotFromModelsDev({
        router: { models: { "vertex/shared": { id: "vertex/shared", limit: { output: 1_048_576 } } } },
        vertex: { models: { shared: { id: "shared", limit: usual } } },
        other: { models: { shared: { id: "shared", limit: usual } } },
        reseller: { models: { "vertex/shared": { id: "vertex/shared", limit: { output: 4_096 } } } },
        small: { models: { shared: { id: "shared", limit: { ...usual, output: 8_192 } } } },
      }).models
      expect(models["shared"]).toEqual({ id: "shared", limit: usual, lowerOutputLimits: { small: 8_192 } })
      expect(models["vertex/shared"]?.limit).toEqual(usual)
      const maxOutput = (providerID: string, modelID = "shared") =>
        getModelCapabilities({
          providerID,
          modelID,
          bundledSnapshot: { generatedAt: "2027-01-02T00:00:00.000Z", sourceUrl: "fixture", models },
        }).maxOutputTokens
      expect([maxOutput("small"), maxOutput("other"), maxOutput("vertex")]).toEqual([8_192, 65_536, 65_536])
      expect(maxOutput("reseller", "vertex/shared")).toBe(4_096)
    })
  })

  test("ignores malformed provider entries and missing fields", () => {
    const raw = {
      invalidProvider: null,
      anthropic: {
        models: {
          "claude-sonnet-4-6": {
            reasoning: true,
          },
          "bad-model": "invalid",
        },
      },
      openai: {
        models: {
          "gpt-5.4": {
            id: "GPT-5.4",
            modalities: {
              input: ["text", 1],
            },
          },
        },
      },
    }

    const snapshot = buildModelCapabilitiesSnapshotFromModelsDev(raw)

    expect(snapshot.models["claude-sonnet-4-6"]).toEqual({
      id: "claude-sonnet-4-6",
      reasoning: true,
    })
    expect(snapshot.models["gpt-5.4"]).toEqual({
      id: "GPT-5.4",
      modalities: {
        input: ["text"],
      },
    })
    expect(snapshot.models["bad-model"]).toBeUndefined()
  })

  test("fetches snapshot using injected fetch implementation", async () => {
    const sourceUrl = "https://fixture.local/models.json"
    const fetchImpl = async () =>
      new Response(
        JSON.stringify({
          openai: {
            models: {
              "gpt-5.4": {
                id: "gpt-5.4",
                limit: {
                  output: 128_000,
                },
              },
            },
          },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )

    const snapshot = await fetchModelCapabilitiesSnapshot({ sourceUrl, fetchImpl })

    expect(snapshot.sourceUrl).toBe(sourceUrl)
    expect(snapshot.models["gpt-5.4"]?.limit?.output).toBe(128_000)
  })
})
