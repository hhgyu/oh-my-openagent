import { describe, expect, test } from "bun:test"
import { OmoConfigSchema } from "@oh-my-opencode/omo-config-core"
import { catalogModel } from "../facts.test-support"
import type { BoundMemorySession } from "../binding"
import { createKibitzerModelResolver, resolveKibitzerModel } from "./model"

const config = (input: Record<string, unknown>) => OmoConfigSchema.parse(input)

describe("kibitzer recall model selection", () => {
  test("#given a quick category chain whose primary has no consented provider #then the first available category candidate leads and the rest of the category chain follows", () => {
    // given
    const settings = config({
      categories: { quick: { models: ["stranger/first", "acme/second", "acme/third"] } },
    })
    const catalog = [catalogModel("acme", "second"), catalogModel("acme", "third"), catalogModel("acme", "large")]
    // when
    const resolution = resolveKibitzerModel("quick", settings, catalog, new Set(["acme"]))
    // then
    expect(resolution.kind).toBe("resolved")
    if (resolution.kind !== "resolved") return
    expect(resolution.candidates[0]).toEqual({ model: "acme/second" })
    expect(resolution.candidates.map((candidate) => candidate.model)).toContain("acme/third")
    expect(resolution.candidates.map((candidate) => candidate.model)).not.toContain("acme/large")
  })

  test("#given a category whose chain resolves nothing while other consented models exist #then the registry rung beyond the category is refused", () => {
    // given
    const settings = config({ categories: { custom: { model: "stranger/only" } } })
    const catalog = [catalogModel("acme", "large")]
    // when
    const resolution = resolveKibitzerModel("custom", settings, catalog, new Set(["acme"]))
    // then
    expect(resolution).toMatchObject({ kind: "unavailable", category: "custom" })
  })

  test("#given no model catalog #then nothing resolves", () => {
    // given
    const settings = config({ categories: { quick: { model: "acme/quick" } } })
    // when
    const resolution = resolveKibitzerModel("quick", settings, undefined, new Set(["acme"]))
    // then
    expect(resolution).toMatchObject({ kind: "unavailable", category: "quick" })
  })

  const onlySessionProvider = [catalogModel("custom", "mine")]

  test("#given quick has no usable model and the session's model is offered #then it judges at the category that was missing", () => {
    // when
    const resolution = resolveKibitzerModel("quick", config({}), onlySessionProvider, new Set(), "custom/mine")
    // then
    expect(resolution).toEqual({
      kind: "resolved",
      category: "quick",
      candidates: [{ model: "custom/mine" }],
      sessionModel: true,
    })
  })

  test.each([
    ["the user pinned quick", "quick", { categories: { quick: { model: "stranger/only" } } }],
    ["the user disabled quick", "quick", { categories: { quick: { disable: true } } }],
    ["recall uses another category", "custom", { categories: { custom: { model: "stranger/only" } } }],
    ["the session's model is excluded", "quick", { exclude_models: ["custom/mine"] }],
  ])("#given %s #then the session's model is not used", (_name, category, input) => {
    // when
    const resolution = resolveKibitzerModel(category, config(input), onlySessionProvider, new Set(), "custom/mine")
    // then
    expect(resolution).toMatchObject({ kind: "unavailable", category })
  })

  const mine = catalogModel("custom", "mine")
  test.each([
    ["disabled", { ...mine, availability: { ...mine.availability, enabled: false } }],
    [
      "of a disabled provider",
      { ...mine, availability: { ...mine.availability, providerActivation: "disabled" as const } },
    ],
    ["of an unlisted provider", { ...mine, availability: { ...mine.availability, providerListed: false } }],
    ["not a chat model", { ...mine, type: "embedding" }],
  ])("#given the session's model is %s #then it is not used", (_name, model) => {
    const resolution = resolveKibitzerModel("quick", config({}), [model], new Set(), "custom/mine")

    expect(resolution).toMatchObject({ kind: "unavailable", category: "quick" })
  })

  test("#given quick resolves #when the session's model cannot be read #then the judge still runs on quick", async () => {
    const settings = config({
      categories: { quick: { model: "acme/quick" } },
      memory: { recall: { session_model_fallback: true } },
    })
    const resolve = createKibitzerModelResolver({
      loadConfig: () => settings,
      catalog: async () => [catalogModel("acme", "quick")],
      consentedProviders: async () => new Set(["acme"]),
    })
    const bound = { directory: "/work", identity: "agent" } as unknown as BoundMemorySession

    const resolution = await resolve(bound, () => Promise.reject(new Error("session lookup failed")))

    expect(resolution).toMatchObject({ kind: "resolved", candidates: [{ model: "acme/quick" }] })
  })

  test.each([
    [false, "unavailable"],
    [true, "resolved"],
  ])("#given session_model_fallback is %p #then the resolver answers %s", async (optedIn, kind) => {
    // given
    const settings = config({ memory: { recall: { session_model_fallback: optedIn } } })
    const resolve = createKibitzerModelResolver({
      loadConfig: () => settings,
      catalog: async () => onlySessionProvider,
      consentedProviders: async () => new Set<string>(),
    })
    const bound = { directory: "/work", identity: "agent" } as unknown as BoundMemorySession
    // when
    const resolution = await resolve(bound, async () => "custom/mine")
    // then
    expect(resolution.kind).toBe(kind as "resolved" | "unavailable")
  })

  test("#given the opt-in was on when the session bound #when the whole memory block is deleted #then the default applies", async () => {
    // given
    const bound = {
      directory: "/work",
      identity: "agent",
      settings: config({ memory: { recall: { session_model_fallback: true } } }).memory,
    } as unknown as BoundMemorySession
    const resolve = createKibitzerModelResolver({
      loadConfig: () => config({}),
      catalog: async () => onlySessionProvider,
      consentedProviders: async () => new Set<string>(),
    })
    // when
    const resolution = await resolve(bound, async () => "custom/mine")
    // then
    expect(resolution).toMatchObject({ kind: "unavailable", category: "quick" })
  })
})
