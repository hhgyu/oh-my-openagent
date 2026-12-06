import { describe, expect, it } from "bun:test"

import type { Context } from "@opencode/plugin/tui/context"
import { buildViewNodes, describeView } from "../../features/tui-sidebar/render-view"
import { modelsView, registerModelsPanel } from "./models-panel"

const theme = { text: "text", textMuted: "muted", info: "info", borderSubtle: "border" }

describe("v2 models panel", () => {
  it("#given configured agents and categories #when building the view #then it renders the Models roster", () => {
    // given
    const rows = [
      { label: "oracle", model: "gpt-6.2-sol" },
      { label: "deep-low", model: "glm-5.3-flash" },
    ]

    // when
    const [root] = buildViewNodes(modelsView(rows), theme)
    const description = describeView(modelsView(rows))

    // then
    expect(root?.children?.[0]?.text).toBe("Models")
    expect(description).toContain("oracle gpt-6.2-sol")
    expect(description).toContain("deep-low glm-5.3-flash")
  })

  it("#given an empty roster #when building the view #then it renders the empty-state line", () => {
    // when
    const description = describeView(modelsView([]))

    // then
    expect(description).toContain("No configured models")
  })

  it("#given delimiter-containing rosters #when the rows change #then it does not reuse a colliding key", async () => {
    // given
    let rows = [{ label: "a", model: "b\u0000c" }]
    const state = { revision: 0 }
    const context = {
      location: { directory: "/tmp" },
      storage: {
        memory: () => [
          state,
          (update: (draft: { revision: number }) => void) => {
            update(state)
          },
        ],
      },
      ui: {
        slot: () => () => undefined,
      },
    } as unknown as Context

    // when
    const close = registerModelsPanel(context, {
      load: () => rows,
      refreshMs: 5,
    })
    rows = [{ label: "a\u0000b", model: "c" }]
    await new Promise((resolve) => setTimeout(resolve, 20))

    // then
    expect(state.revision).toBe(2)
    close()
  })

  it("#given the slot surface #when the panel registers #then it claims sidebar content and refreshes once", () => {
    // given
    const claims: string[] = []
    const state = { revision: 0 }
    const context = {
      location: { directory: "/tmp" },
      storage: {
        memory: () => [
          state,
          (update: (draft: { revision: number }) => void) => {
            update(state)
          },
        ],
      },
      ui: {
        slot: (claim: { readonly append?: string }) => {
          claims.push(claim.append ?? "other")
          return () => undefined
        },
      },
    } as unknown as Context

    // when
    const close = registerModelsPanel(context, {
      load: () => [{ label: "oracle", model: "gpt-6.2-sol" }],
      refreshMs: 60_000,
    })

    // then
    expect(claims).toEqual(["sidebar.content"])
    expect(state.revision).toBe(1)
    close()
  })
})
