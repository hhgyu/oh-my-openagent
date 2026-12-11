import { describe, expect, it } from "bun:test"

import { materializeNode } from "../../features/tui-sidebar/materialize"
import { buildViewNodes } from "../../features/tui-sidebar/render-view"
import { panelTheme } from "./panel-runtime"
import { mountProgressPanel } from "./progress-panel"
import { createFakePanelHost, createFakeUlwFeed, solidNodeFactory, textValues, type SolidNode } from "./test-support"

const nestedTheme = {
  text: {
    base: "base",
    muted: "muted",
    action: { primary: { base: "accent" } },
    feedback: {
      info: { base: "info" },
      success: { base: "success" },
      error: { base: "error" },
      warning: { base: "warning" },
    },
  },
  border: { base: "border" },
}

describe("v2 panel runtime", () => {
  it("#given a nested host theme #when mapping it #then it uses the feedback, action and border tokens", () => {
    // when
    const theme = panelTheme(nestedTheme)

    // then
    expect(theme).toEqual({
      text: "base",
      textMuted: "muted",
      info: "info",
      success: "success",
      error: "error",
      warning: "warning",
      accent: "accent",
      borderSubtle: "border",
    })
  })

  it("#given an unexpected theme shape #when mapping it #then it falls back without throwing", () => {
    // when
    const missing = panelTheme(undefined)
    const partial = panelTheme({ text: "flat", border: null })

    // then
    expect(missing.text).toBeUndefined()
    expect(missing.borderSubtle).toBeUndefined()
    expect(partial.text).toBeUndefined()
    expect(partial.info).toBeUndefined()
  })

  it("#given a view node #when materializing it #then it builds the nested Solid tree", () => {
    // when
    const node = materializeNode(
      {
        kind: "box",
        props: { borderColor: "border" },
        children: [{ kind: "text", props: { fg: "base" }, text: "Models" }],
      },
      solidNodeFactory,
    )

    // then
    expect(node.tag).toBe("box")
    expect(node.props).toEqual({ borderColor: "border" })
    expect(node.children).toEqual([{ tag: "text", props: { fg: "base" }, children: ["Models"] }])
  })

  it("#given the sidebar slot #when the idle panel renders #then it maps the theme and materializes the roster", async () => {
    // given
    const host = createFakePanelHost(nestedTheme)
    const close = mountProgressPanel(host, {
      ulw: createFakeUlwFeed().connect,
      loadModels: () => [{ label: "oracle", model: "gpt-6.2-sol" }],
      schedule: () => () => undefined,
      renderEmpty: () => undefined,
      render: (view, theme): SolidNode | undefined => {
        const [root] = buildViewNodes(view, theme)
        return root === undefined ? undefined : materializeNode(root, solidNodeFactory)
      },
    })

    // when
    host.render("ses_a")
    await Promise.resolve()
    const node = host.render("ses_a")

    // then
    expect(Reflect.get(node ?? {}, "props")).toMatchObject({ borderColor: "border" })
    expect(textValues(node)).toContain("Models")
    expect(textValues(node)).toContain("oracle gpt-6.2-sol")
    close()
  })
})
