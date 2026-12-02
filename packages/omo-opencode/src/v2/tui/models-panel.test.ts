import { describe, expect, it } from "bun:test"

import { buildViewNodes, describeView } from "../../features/tui-sidebar/render-view"
import { modelsView } from "./models-panel"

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
})
