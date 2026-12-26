/// <reference types="bun-types" />

import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as connectedProvidersCache from "../../shared/connected-providers-cache"
import { getFirstFallbackModel } from "./model-resolution"

const SISYPHUS_PRIMARY = {
  fallbackChain: [
    {
      providers: ["anthropic", "github-copilot", "opencode"],
      model: "claude-opus-5",
      variant: "max",
    },
  ],
}

afterEach(() => {
  connectedProvidersCache._resetMemCacheForTesting()
})

describe("getFirstFallbackModel", () => {
  describe("#given a fallback entry with multiple providers", () => {
    test("#when availableModels only lists a later provider #then that provider is chosen", () => {
      // given
      const cacheSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(null)
      const availableModels = new Set(["github-copilot/claude-opus-5"])

      try {
        // when
        const result = getFirstFallbackModel(SISYPHUS_PRIMARY, availableModels)

        // then
        expect(result).toEqual({
          model: "github-copilot/claude-opus-5",
          provenance: "provider-fallback",
          variant: "max",
        })
      } finally {
        cacheSpy.mockRestore()
      }
    })

    test("#when availableModels is empty and a later provider is connected #then that provider is chosen", () => {
      // given
      const cacheSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue([
        "github-copilot",
        "opencode",
      ])

      try {
        // when
        const result = getFirstFallbackModel(SISYPHUS_PRIMARY, new Set())

        // then
        expect(result).toEqual({
          model: "github-copilot/claude-opus-5",
          provenance: "provider-fallback",
          variant: "max",
        })
      } finally {
        cacheSpy.mockRestore()
      }
    })

    test("#when no provider is connected or catalogued #then providers[0] is used", () => {
      // given
      const cacheSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(null)

      try {
        // when
        const result = getFirstFallbackModel(SISYPHUS_PRIMARY, new Set())

        // then
        expect(result).toEqual({
          model: "anthropic/claude-opus-5",
          provenance: "provider-fallback",
          variant: "max",
        })
      } finally {
        cacheSpy.mockRestore()
      }
    })
  })

  describe("#given a chain of two models from different providers", () => {
    const chain = {
      fallbackChain: [
        { providers: ["kimi-for-coding", "opencode-go"], model: "kimi-k3" },
        { providers: ["openai"], model: "gpt-6-luna", variant: "low" },
      ],
    }

    test("#when only the second model's provider is connected #then the second model is used with its variant", () => {
      const cacheSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(["openai"])
      try {
        expect(getFirstFallbackModel(chain, new Set())).toEqual({
          model: "openai/gpt-6-luna",
          provenance: "provider-fallback",
          variant: "low",
        })
      } finally {
        cacheSpy.mockRestore()
      }
    })

    test("#when the cache names one provider and the model set another #then the one with models is used", () => {
      const cacheSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue([
        "kimi-for-coding",
      ])
      try {
        expect(getFirstFallbackModel(chain, new Set(["opencode-go/glm-5.3"]))?.model).toStartWith("opencode-go/")
      } finally {
        cacheSpy.mockRestore()
      }
    })
  })

  describe("#given an empty requirement", () => {
    test("#when fallbackChain is missing #then undefined is returned", () => {
      expect(getFirstFallbackModel(undefined, new Set())).toBeUndefined()
      expect(getFirstFallbackModel({ fallbackChain: [] }, new Set())).toBeUndefined()
    })
  })
})
