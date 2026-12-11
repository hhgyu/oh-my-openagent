import { describe, expect, it } from "bun:test"

import { describeView } from "../../features/tui-sidebar/render-view"
import { modelsView, registerModelsPanel } from "./models-panel"
import { createFakePanelHost } from "./test-support"

function manualSchedule() {
  const schedule = { tick: () => undefined as void, stopped: false }
  return {
    schedule,
    option: (refresh: () => void) => {
      schedule.tick = refresh
      return () => {
        schedule.stopped = true
      }
    },
  }
}

describe("v2 models panel", () => {
  it("#given configured agents and categories #when building the view #then it renders the Models roster", () => {
    // given
    const rows = [
      { label: "oracle", model: "gpt-6.2-sol" },
      { label: "deep-low", model: "glm-5.3-flash" },
    ]

    // when
    const description = describeView(modelsView(rows))

    // then
    expect(description).toContain("oracle gpt-6.2-sol")
    expect(description).toContain("deep-low glm-5.3-flash")
  })

  it("#given an empty roster #when building the view #then it renders the empty-state line", () => {
    // when
    const description = describeView(modelsView([]))

    // then
    expect(description).toContain("No configured models")
  })

  it("#given delimiter-containing rosters #when the rows change #then it does not reuse a colliding key", () => {
    // given
    const host = createFakePanelHost()
    const { schedule, option } = manualSchedule()
    let rows = [{ label: "a", model: "b\u0000c" }]
    const close = registerModelsPanel(host, { load: () => rows, schedule: option, render: () => undefined })

    // when
    rows = [{ label: "a\u0000b", model: "c" }]
    schedule.tick()

    // then
    expect(host.revision("omo.models.panel")).toBe(2)
    close()
  })

  it("#given the slot surface #when the panel registers and closes #then it claims sidebar content once and releases it", () => {
    // given
    const host = createFakePanelHost()
    const { schedule, option } = manualSchedule()

    // when
    const close = registerModelsPanel(host, {
      load: () => [{ label: "oracle", model: "gpt-6.2-sol" }],
      schedule: option,
    })
    close()
    close()

    // then
    expect(host.claims.map((claim) => claim.append)).toEqual(["sidebar.content"])
    expect(host.revision("omo.models.panel")).toBe(1)
    expect(schedule.stopped).toBe(true)
    expect(host.released()).toBe(1)
  })

  it("#given a loader that throws a non-Error value #when polling repeatedly #then it logs the failure once and keeps polling", () => {
    // given
    const host = createFakePanelHost()
    const { schedule, option } = manualSchedule()
    const warnings: string[] = []
    let failure: unknown = "config unreadable"
    const close = registerModelsPanel(host, {
      load: () => {
        if (failure !== undefined) throw failure
        return [{ label: "oracle", model: "gpt-6.2-sol" }]
      },
      schedule: option,
      warn: (message) => warnings.push(message),
      render: () => undefined,
    })

    // when
    schedule.tick()
    failure = undefined
    schedule.tick()

    // then
    expect(warnings).toEqual(["[oh-my-openagent/v2] models roster unavailable: config unreadable"])
    expect(host.revision("omo.models.panel")).toBe(1)
    close()
  })
})
