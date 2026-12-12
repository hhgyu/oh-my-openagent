import { describe, expect, it } from "bun:test"

import { describeView } from "../../features/tui-sidebar/render-view"
import type { RosterRow } from "../../features/tui-sidebar/state-types"
import { loopState, mountProgressPanel, progressView, readAgents } from "./progress-panel"
import { createFakePanelHost, createFakeUlwFeed, type FakePanelHost } from "./test-support"

const roster: readonly RosterRow[] = [{ label: "oracle", model: "gpt-6.2-sol" }]
const progress = { goalsDone: 1, goalsTotal: 3, pass: 2, fail: 1, pending: 4, blocked: 0, activeGoal: "Render panel" }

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

function mount(host: FakePanelHost, options: { loadModels?: (directory: string) => readonly RosterRow[] } = {}) {
  const feed = createFakeUlwFeed()
  const { schedule, option } = manualSchedule()
  const warnings: string[] = []
  const close = mountProgressPanel(host, {
    ulw: feed.connect,
    loadModels: options.loadModels ?? (() => roster),
    schedule: option,
    warn: (message) => warnings.push(message),
    render: (view, theme) => `${describeView(view)} | fg=${String(theme.text)}`,
    renderEmpty: () => "empty",
  })
  return { feed, schedule, warnings, close }
}

async function renderSettled(host: FakePanelHost, sessionID: string): Promise<unknown> {
  host.render(sessionID)
  await Promise.resolve()
  return host.render(sessionID)
}

describe("v2 progress panel", () => {
  it("#given running agents #when building the view #then the active view replaces the Models roster", () => {
    // when
    const description = describeView(
      progressView({ models: roster, agents: [{ name: "explore", status: "running" }], loop: { kind: "none" } }),
    )

    // then
    expect(description).toContain("explore")
    expect(description).not.toContain("oracle gpt-6.2-sol")
  })

  it("#given no running agents or loop #when building the view #then it falls back to the Models roster", () => {
    // when
    const description = describeView(progressView({ models: roster, agents: [], loop: { kind: "none" } }))

    // then
    expect(description).toContain("oracle gpt-6.2-sol")
  })

  it("#given an active ULW status with progress #when building the view #then it renders the goal counters", () => {
    // when
    const loop = loopState({ sessionID: "ses_a", active: true, progress })
    const inactive = loopState({ sessionID: "ses_a", active: false, progress })
    const description = describeView(progressView({ models: roster, agents: [], loop }))

    // then
    expect(inactive).toEqual({ kind: "none" })
    expect(description).toContain("goals 1/3")
    expect(description).toContain("pass 2")
    expect(description).toContain("Render panel")
  })

  it("#given a session family #when reading agents #then each running session is listed without dedupe", () => {
    // given
    const host = createFakePanelHost()
    host.families.set("root", ["root", "child-a", "child-b", "child-c"])
    host.sessions.set("root", { status: "running", agent: "sisyphus" })
    host.sessions.set("child-a", { status: "running", agent: "explore" })
    host.sessions.set("child-b", { status: "running", agent: "explore" })
    host.sessions.set("child-c", { status: "idle", agent: "oracle" })

    // when
    const agents = readAgents(host.data.session, "root", (info, id) => info?.agent ?? id)

    // then
    expect(agents.map((agent) => agent.name)).toEqual(["explore", "explore", "sisyphus"])
  })

  it("#given an interrupted child still reported as running #when reading agents #then it is not listed", () => {
    // given
    const host = createFakePanelHost()
    host.families.set("root", ["root", "child"])
    host.sessions.set("root", { status: "running", agent: "sisyphus" })
    host.sessions.set("child", {
      status: "running",
      agent: "explore",
      messages: [
        { type: "user", time: { created: 1 } },
        { type: "assistant", finish: "error", time: { created: 2 } },
      ],
    })

    // when
    const agents = readAgents(host.data.session, "root", (info, id) => info?.agent ?? id)

    // then
    expect(agents.map((agent) => agent.name)).toEqual(["sisyphus"])
  })

  it("#given the slot surface #when the panel registers and closes #then it claims sidebar content once and releases everything", () => {
    // given
    const host = createFakePanelHost()
    const { feed, schedule, close } = mount(host)

    // when
    close()
    close()

    // then
    expect(host.claims.map((claim) => claim.append)).toEqual(["sidebar.content"])
    expect(schedule.stopped).toBe(true)
    expect(feed.closed()).toBe(true)
    expect(host.released()).toBe(1)
  })

  it("#given an idle session #when the panel renders #then it shows the Models roster with the current theme", async () => {
    // given
    const theme = { text: { base: "first" } }
    const host = createFakePanelHost(theme)
    const { close } = mount(host)

    // when
    const first = await renderSettled(host, "ses_a")
    theme.text.base = "second"
    const second = host.render("ses_a")

    // then
    expect(first).toContain("oracle gpt-6.2-sol")
    expect(first).toContain("fg=first")
    expect(second).toContain("fg=second")
    close()
  })

  it("#given a running child agent #when the poll runs #then the panel switches to the agents view and back when it stops", async () => {
    // given
    const host = createFakePanelHost()
    host.agentNames.list = () => [{ id: "explore", name: "Explore" }]
    host.families.set("ses_a", ["ses_a", "child"])
    const { schedule, close } = mount(host)
    await renderSettled(host, "ses_a")

    // when
    host.sessions.set("child", { status: "running", agent: "explore" })
    schedule.tick()
    const running = host.render("ses_a")
    host.sessions.set("child", { status: "idle", agent: "explore" })
    schedule.tick()
    const idle = host.render("ses_a")

    // then
    expect(running).toContain("Explore")
    expect(running).not.toContain("oracle gpt-6.2-sol")
    expect(idle).toContain("oracle gpt-6.2-sol")
    close()
  })

  it("#given a ULW update for the selected session #when it arrives #then the panel shows the loop and falls back when it ends", async () => {
    // given
    const host = createFakePanelHost()
    const { feed, close } = mount(host)
    await renderSettled(host, "ses_a")

    // when
    feed.publish({ sessionID: "ses_a", active: true, progress })
    await Promise.resolve()
    const live = host.render("ses_a")
    feed.publish({ sessionID: "ses_a", active: false })
    await Promise.resolve()
    const ended = host.render("ses_a")

    // then
    expect(feed.selected).toEqual(["ses_a"])
    expect(live).toContain("goals 1/3")
    expect(ended).toContain("oracle gpt-6.2-sol")
    close()
  })

  it("#given a running session A and a live loop for A #when switching to B #then B shows neither A's agents nor A's loop", async () => {
    // given
    const host = createFakePanelHost()
    host.sessions.set("ses_a", { status: "running", agent: "sisyphus" })
    const { feed, close } = mount(host)
    feed.publish({ sessionID: "ses_a", active: true, progress })
    const a = await renderSettled(host, "ses_a")

    // when
    const switching = host.render("ses_b")
    await Promise.resolve()
    const b = host.render("ses_b")

    // then
    expect(a).toContain("sisyphus")
    expect(a).toContain("goals 1/3")
    expect(switching).toBe("empty")
    expect(b).not.toContain("sisyphus")
    expect(b).not.toContain("goals 1/3")
    expect(b).toContain("oracle gpt-6.2-sol")
    close()
  })

  it("#given idle session A showing Models #when switching to B and back to A before B commits #then the next refresh renders A's Models view", async () => {
    // given
    const host = createFakePanelHost()
    const { schedule, warnings, close } = mount(host)
    const a = await renderSettled(host, "ses_a")

    // when
    host.render("ses_b")
    const returning = host.render("ses_a")
    await Promise.resolve()
    const settled = host.render("ses_a")
    schedule.tick()
    const polled = host.render("ses_a")

    // then
    expect(a).toContain("oracle gpt-6.2-sol")
    expect(returning).toBe("empty")
    expect(settled).toContain("oracle gpt-6.2-sol")
    expect(polled).toContain("oracle gpt-6.2-sol")
    expect(warnings).toEqual([])
    close()
  })

  it("#given session B showing Models #when switching to A and back to B before A commits #then the next refresh renders B's Models view", async () => {
    // given
    const host = createFakePanelHost()
    const { close } = mount(host)
    await renderSettled(host, "ses_b")

    // when
    host.render("ses_a")
    host.render("ses_b")
    await Promise.resolve()
    const settled = host.render("ses_b")

    // then
    expect(settled).toContain("oracle gpt-6.2-sol")
    close()
  })

  it("#given rapid A/B toggling #when the toggling stops on either session #then that session's own view renders", async () => {
    // given
    const host = createFakePanelHost()
    host.families.set("ses_a", ["ses_a", "child"])
    host.sessions.set("child", { status: "running", agent: "explore" })
    const { schedule, close } = mount(host)
    await renderSettled(host, "ses_a")

    // when
    for (const id of ["ses_b", "ses_a", "ses_b", "ses_a", "ses_b"]) host.render(id)
    await Promise.resolve()
    const onB = host.render("ses_b")
    for (const id of ["ses_a", "ses_b", "ses_a"]) host.render(id)
    schedule.tick()
    const onA = host.render("ses_a")

    // then
    expect(onB).toContain("oracle gpt-6.2-sol")
    expect(onB).not.toContain("explore running")
    expect(onA).toContain("explore running")
    close()
  })

  it("#given an empty agent id and no agent name #when reading agents #then it falls back to a non-empty label", async () => {
    // given
    const host = createFakePanelHost()
    host.families.set("ses_a", ["ses_a", ""])
    host.sessions.set("", { status: "running" })
    const { close } = mount(host)

    // when
    const rendered = await renderSettled(host, "ses_a")

    // then
    expect(rendered).toContain("unknown")
    close()
  })

  it("#given delimiter-containing rosters #when the rows change #then it does not reuse a colliding key", async () => {
    // given
    const host = createFakePanelHost()
    let rows: readonly RosterRow[] = [{ label: "a", model: "b\u0000c" }]
    const { schedule, close } = mount(host, { loadModels: () => rows })
    await renderSettled(host, "ses_a")

    // when
    rows = [{ label: "a\u0000b", model: "c" }]
    schedule.tick()

    // then
    expect(host.revision("omo.progress.panel")).toBe(2)
    close()
  })

  it("#given a running agent #when it goes idle while the roster load throws #then the panel drops the agent and shows the last roster", async () => {
    // given
    const host = createFakePanelHost()
    let failure: Error | undefined
    host.families.set("ses_a", ["ses_a", "child"])
    const { schedule, warnings, close } = mount(host, {
      loadModels: () => {
        if (failure !== undefined) throw failure
        return roster
      },
    })
    await renderSettled(host, "ses_a")
    host.sessions.set("child", { status: "running", agent: "explore" })
    schedule.tick()
    const running = host.render("ses_a")

    // when
    failure = new Error("config unreadable")
    host.sessions.set("child", { status: "idle", agent: "explore" })
    schedule.tick()
    const idle = host.render("ses_a")

    // then
    expect(running).toContain("explore running")
    expect(idle).not.toContain("explore running")
    expect(idle).toContain("oracle gpt-6.2-sol")
    expect(warnings).toEqual(["[oh-my-openagent/v2] models roster unavailable: config unreadable"])
    close()
  })

  it("#given a running agent and no roster ever loaded #when it goes idle while the roster load throws #then the panel shows the empty Models state", async () => {
    // given
    const host = createFakePanelHost()
    host.families.set("ses_a", ["ses_a", "child"])
    host.sessions.set("child", { status: "running", agent: "explore" })
    const { schedule, close } = mount(host, {
      loadModels: () => {
        throw new Error("config unreadable")
      },
    })
    const running = await renderSettled(host, "ses_a")

    // when
    host.sessions.set("child", { status: "idle", agent: "explore" })
    schedule.tick()
    const idle = host.render("ses_a")

    // then
    expect(running).toContain("explore running")
    expect(idle).not.toContain("explore running")
    expect(idle).toContain("No configured models")
    close()
  })

  it("#given failing lookups that throw non-Error values #when polling repeatedly #then each failure is logged once and the panel recovers", async () => {
    // given
    const host = createFakePanelHost()
    let failure: unknown = "config unreadable"
    host.agentNames.list = () => {
      throw "location not synced"
    }
    host.families.set("ses_a", ["ses_a", "child"])
    host.sessions.set("child", { status: "running", agent: "explore" })
    const { schedule, warnings, close } = mount(host, {
      loadModels: () => {
        if (failure !== undefined) throw failure
        return roster
      },
    })

    // when
    const running = await renderSettled(host, "ses_a")
    schedule.tick()
    host.sessions.set("child", { status: "idle", agent: "explore" })
    schedule.tick()
    schedule.tick()
    failure = undefined
    schedule.tick()
    const recovered = host.render("ses_a")

    // then
    expect(running).toContain("explore")
    expect(recovered).toContain("oracle gpt-6.2-sol")
    expect(warnings).toEqual([
      "[oh-my-openagent/v2] agent names unavailable: location not synced",
      "[oh-my-openagent/v2] models roster unavailable: config unreadable",
    ])
    close()
  })
})
