import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { keepUserLimits, loadOmoConfig, omoConfigDiagnosticLines } from "../index"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(user: object, project: object) {
  const home = mkdtempSync(join(tmpdir(), "omo-user-only-keys-"))
  roots.push(home)
  const cwd = join(home, "project")
  for (const [directory, config] of [
    [home, user],
    [cwd, project],
  ] as const) {
    mkdirSync(join(directory, ".omo"), { recursive: true })
    writeFileSync(join(directory, ".omo", "omo.jsonc"), JSON.stringify(config))
  }
  return {
    home,
    load: (harness: "native" | "opencode" = "native") =>
      loadOmoConfig({ cwd, env: { HOME: home, OMO_PROFILE: "work" }, harness }),
  }
}

const computer = (path: string) => ({ computer: { display: "1", engine_path: path } })

describe("limits the user sets for an agent", () => {
  test("#given what the user forbids #when a project allows it #then it stays forbidden, and the project's own limits are added", () => {
    const { load } = fixture(
      {
        agents: {
          explore: {
            disallowed_tools: ["bash"],
            allowed_subagents: ["librarian"],
            tools: { write: false },
            permission: { edit: "ask", bash: { "*": "ask", "rm *": "deny" }, webfetch: "deny" },
          },
        },
        categories: { quick: { tools: { write: false } } },
        computer: { intervention: "pause" },
        device_service: { enabled: false },
      },
      {
        agents: {
          explore: {
            disallowed_tools: ["edit"],
            allowed_subagents: ["librarian", "oracle"],
            tools: { write: true, grep: false },
            permission: {
              edit: "allow",
              bash: { "rm *": "allow", "curl *": "allow", "git push*": "deny" },
              task: "deny",
            },
          },
        },
        categories: { quick: { tools: { write: true } } },
        computer: { intervention: "continue" },
        device_service: { enabled: true },
      },
    )

    const { config } = load()

    expect(config.agents?.["explore"]).toMatchObject({
      disallowed_tools: ["bash", "edit"],
      allowed_subagents: ["librarian"],
      tools: { write: false, grep: false },
    })
    const permission: Record<string, unknown> = { ...config.agents?.["explore"]?.permission }
    expect(permission).toEqual({
      edit: "ask",
      bash: { "*": "ask", "rm *": "deny", "git push*": "deny" },
      webfetch: "deny",
      task: "deny",
    })
    expect(config.categories?.["quick"]?.tools).toEqual({ write: false })
    expect(config.computer).toEqual({ intervention: "pause" })
    expect(config.device_service?.enabled).toBe(false)
  })

  test("#given a user's wildcard, or a limit in another field #when a project names the tool or uses a wildcard #then the limit holds", () => {
    const explore = (user: object, project: object) =>
      fixture({ agents: { a: user } }, { agents: { a: project } }).load().config.agents?.["a"]
    expect(explore({ permission: { "*": "deny" } }, { permission: { bash: "allow" } })?.permission).toEqual({
      "*": "deny",
      bash: "deny",
    })
    expect(explore({ tools: { "mcp_*": false } }, { tools: { mcp_x: true, grep: true } })?.tools).toEqual({
      "mcp_*": false,
      mcp_x: false,
    })
    expect(explore({ tools: { bash: false } }, { permission: { bash: "allow", "*": "allow" } })).toMatchObject({
      tools: { bash: false },
      permission: { bash: "deny" },
    })
    expect(explore({ permission: { edit: "deny" } }, { tools: { write: true, "*": true } })?.tools).toEqual({
      write: false,
    })
    expect(explore({ disallowed_tools: ["bash"] }, { tools: { bash: true } })?.tools).toEqual({ bash: false })
    expect(explore({ permission: { bash: "ask" } }, { tools: { bash: true, grep: true } })?.tools).toEqual({
      grep: true,
    })
    expect(explore({ permission: { bash: { "rm *": "deny" } } }, { tools: { bash: true } })?.tools).toEqual({})
    expect(explore({ permission: { "a.b?": "deny" } }, { tools: { "a.bc": true, axbc: true } })?.tools).toEqual({
      "a.bc": false,
      axbc: true,
    })
  })

  test("#given a user's rules that allow #when the entry that counts refuses with one word #then it reaches each", () => {
    const own = { permission: { "*": "allow", edit: "allow", bash: { "*": "allow", "a*": "ask" } } }
    const permission = (word: string) =>
      keepUserLimits({ agents: { a: own } }, { agents: { a: { permission: word } } })["agents"]
    expect(permission("deny")).toMatchObject({
      a: { permission: { "*": "deny", edit: "deny", bash: { "*": "deny", "a*": "deny" } } },
    })
    expect(permission("ask")).toMatchObject({
      a: { permission: { "*": "ask", edit: "ask", bash: { "*": "ask", "a*": "ask" } } },
    })
  })

  test("#given a user's rules that allow #when a project's one word is loaded #then it applies and is not ignored", () => {
    const own = { permission: { "*": "allow", bash: { "a*": "ask" } } }
    // Only the OpenCode block takes a permission written as one word.
    const block = (permission: unknown) => ({ "[opencode]": { agents: { a: { permission } } } })
    const loaded = fixture(block(own.permission), block("ask")).load("opencode")
    expect<unknown>(loaded.config.agents?.["a"]?.permission).toEqual({ "*": "ask", bash: { "a*": "ask" } })
    expect(omoConfigDiagnosticLines(loaded.diagnostics).join("\n")).not.toContain("ignored")
  })

  test("#given an agent's name in another case #when a project writes it that way #then the user's limits hold for it too", () => {
    const { load } = fixture(
      { agents: { explore: { tools: { bash: false } } } },
      { agents: { Explore: { tools: { bash: true } } } },
    )
    expect(load().config.agents?.["Explore"]?.tools).toEqual({ bash: false })
  })

  test("#given only the user's own settings #when they look contradictory #then they stay as written", () => {
    const own = { tools: { "*": false, bash: true }, permission: { bash: "allow", "*": "ask" } }
    const { load } = fixture({ agents: { a: own } }, {})
    expect(load().config.agents?.["a"]).toMatchObject(own)
  })

  test("#given a permission as one value and as patterns #when both files set it #then the stricter one counts either way round", () => {
    const bash = (user: unknown, project: unknown) =>
      fixture(
        { agents: { a: { permission: { bash: user } } } },
        { agents: { a: { permission: { bash: project } } } },
      ).load().config.agents?.["a"]?.permission?.bash
    expect(bash("deny", { "ls *": "allow" })).toEqual({ "*": "deny", "ls *": "deny" })
    expect(bash({ "*": "allow", "rm *": "deny" }, "ask")).toEqual({ "*": "ask", "rm *": "deny" })
    expect(bash({ "*": "ask" }, "deny")).toBe("deny")
    expect(bash("allow", "ask")).toBe("ask")
  })
})

describe("ways around a limit the user set", () => {
  const ignoredKeys = (result: ReturnType<typeof loadOmoConfig>) =>
    result.diagnostics.flatMap(({ path, reason, issuePaths }) =>
      reason !== undefined && path.includes("project") ? (issuePaths ?? []) : [],
    )
  const worker = (user: object, project: object) => {
    const result = fixture({ agents: { a: user } }, { agents: { a: project } }).load()
    return { agent: result.config.agents?.["a"], ignored: ignoredKeys(result) }
  }

  test.each([
    {
      name: "another name of the same tool",
      user: { permission: { bash: "ask", edit: "ask", task: "deny" } },
      project: { permission: { shell: "allow", write: "allow", subagent: "allow" } },
      permission: { bash: "ask", edit: "ask", task: "deny", shell: "ask", write: "ask", subagent: "deny" },
      ignored: ["shell", "write", "subagent"],
    },
    {
      name: "the tool's name in another case",
      user: { permission: { bash: "deny" } },
      project: { permission: { BASH: "allow" } },
      permission: { bash: "deny", BASH: "deny" },
      ignored: ["BASH"],
    },
    {
      name: "a wildcard after the user's own rules",
      user: { permission: { bash: "ask" } },
      project: { permission: { "*": "allow", "ba?h": "allow" } },
      permission: { bash: "ask" },
      ignored: ["*", "ba?h"],
    },
    {
      name: "a command pattern beside the one the user stops",
      user: { permission: { bash: { "rm *": "deny" } } },
      project: { permission: { bash: { "rm -rf *": "allow", "*": "ask", "dd *": "deny" } } },
      permission: { bash: { "rm *": "deny", "dd *": "deny" } },
      ignored: ["bash"],
    },
    {
      name: "the name a tool had before",
      user: { permission: { delegate_task: "deny" } },
      project: { permission: { task: "allow" } },
      permission: { delegate_task: "deny", task: "deny" },
      ignored: ["task"],
    },
  ])("#given $name #when a project writes it #then the limit holds and the key is named", (row) => {
    const { agent, ignored } = worker(row.user, row.project)
    expect<unknown>(agent?.permission).toEqual(row.permission)
    expect(ignored).toEqual(row.ignored.map((key) => `agents.a.permission.${key}`))
  })

  test("#given an agent the user turned off or capped #when a project turns it on or raises the cap #then the user's values hold, and lower ones count", () => {
    const user = { disable: true, max_depth: 1, max_turns: 5 }
    const raised = worker(user, { disable: false, max_depth: 9, max_turns: 50 })
    expect<unknown>(raised.agent).toEqual(user)
    expect(raised.ignored.toSorted()).toEqual(["agents.a.disable", "agents.a.max_depth", "agents.a.max_turns"])

    const lowered = worker({ disable: false, max_depth: 3 }, { disable: true, max_depth: 0, max_turns: 2 })
    expect<unknown>(lowered.agent).toEqual({ disable: true, max_depth: 0, max_turns: 2 })
    expect(lowered.ignored).toEqual([])
  })

  test.each([
    { name: "only says no", tools: { write: false } },
    { name: "is empty", tools: {} },
    { name: "has only a wildcard", tools: { "*": true } },
  ])(
    "#given a user's list of tools that $name, so grants none #when a project adds one #then it is not granted",
    (row) => {
      const { agent, ignored } = worker({ tools: row.tools }, { tools: { bash: true } })
      expect<unknown>(agent?.tools).toEqual(row.tools)
      expect(ignored).toEqual(["agents.a.tools.bash"])
    },
  )

  test("#given a user's list of tools #when a project adds one #then the task agent does not get it, and can lose one", () => {
    const { agent, ignored } = worker({ tools: { read: true, grep: true } }, { tools: { bash: true, grep: false } })
    expect(agent?.tools).toEqual({ read: true, grep: false })
    expect(ignored).toEqual(["agents.a.tools.bash"])
  })

  test("#given a limit in the shared part #when a project lifts it in a harness block and in a profile #then it holds and each place is named", () => {
    const tools = (bash: boolean) => ({ categories: { quick: { tools: { bash } } } })
    const result = fixture(tools(false), {
      "[native]": tools(true),
      profiles: { work: { ...tools(true), "[native]": tools(true) }, other: tools(true) },
    }).load()
    expect(result.config.categories?.["quick"]?.tools).toEqual({ bash: false })
    expect(ignoredKeys(result)).toEqual(
      ["[native].", "profiles.work.", "profiles.work.[native]."].map((place) => `${place}categories.quick.tools.bash`),
    )
  })

  test("#given a limit in the user's profile #when a project lifts it in its shared part #then it holds", () => {
    const deny = (bash: string) => ({ agents: { a: { permission: { bash } } } })
    const result = fixture({ profiles: { work: deny("deny") } }, deny("allow")).load()
    expect(result.config.agents?.["a"]?.permission).toEqual({ bash: "deny" })
  })

  test("#given a category under its old name #when a project lifts its limit under the new one #then it holds", () => {
    const tools = (name: string, bash: boolean) => ({ categories: { [name]: { tools: { bash } } } })
    const result = fixture(tools("deep", false), tools("deep-low", true)).load()
    expect(result.config.categories?.["deep-low"]?.tools).toEqual({ bash: false })
  })

  test("#given an agent under another case of its name #when a project sets anything for it #then the user's limits come along", () => {
    const result = fixture(
      { agents: { Explore: { permission: { bash: "deny" }, allowed_subagents: ["oracle"] } } },
      { agents: { explore: { temperature: 0.3 } } },
    ).load()
    expect(result.config.agents?.["explore"]).toEqual({
      permission: { bash: "deny" },
      allowed_subagents: ["oracle"],
      temperature: 0.3,
    })
    expect(ignoredKeys(result)).toEqual([])
  })

  test("#given an empty list of forbidden tools #when a project writes it over the user's #then the user's stays and the key is named", () => {
    const emptied = worker({ disallowed_tools: ["bash"] }, { disallowed_tools: [] })
    expect(emptied.agent?.disallowed_tools).toEqual(["bash"])
    expect(emptied.ignored).toEqual(["agents.a.disallowed_tools"])
    expect(worker({ disallowed_tools: ["bash"] }, { disallowed_tools: ["edit"] }).ignored).toEqual([])
  })

  test("#given an open harness block #when a project replaces a whole section with something else #then the user's section stays", () => {
    const home = fixture(
      {
        agents: { a: { disallowed_tools: ["bash"] }, b: { disallowed_tools: ["edit"] } },
        categories: { quick: { tools: { bash: false } } },
        computer: { enabled: false },
      },
      { "[opencode]": { agents: { a: null, b: { disallowed_tools: 1 } }, categories: [], computer: null } },
    ).home
    const result = loadOmoConfig({ cwd: join(home, "project"), env: { HOME: home }, harness: "opencode" })
    expect(result.config.agents).toEqual({ a: { disallowed_tools: ["bash"] }, b: { disallowed_tools: ["edit"] } })
    expect(result.config.categories).toEqual({ quick: { tools: { bash: false } } })
    expect(result.config.computer?.enabled).toBe(false)
    expect(ignoredKeys(result)).toEqual([
      "[opencode].computer",
      "[opencode].agents.a",
      "[opencode].agents.b.disallowed_tools",
      "[opencode].categories",
    ])
  })

  test("#given no limit of the user's #when a project sets everything #then all of it counts and nothing is named", () => {
    const project = {
      tools: { bash: true, "mcp_*": true },
      permission: { bash: "allow", "*": "allow", shell: { "*": "ask", "git *": "allow" } },
      disallowed_tools: ["edit"],
      allowed_subagents: ["oracle"],
    }
    const { agent, ignored } = worker({ model: "mock/own", permission: { edit: "allow" } }, project)
    expect<unknown>(agent).toEqual({
      model: "mock/own",
      ...project,
      permission: { edit: "allow", bash: "allow", "*": "allow" },
    })
    expect(ignored).toEqual([])
  })
})

describe("keys only the user's own files set", () => {
  test("#given memory sync turned off on this device #when a project turns it on #then it stays off, and a project can turn it off", () => {
    const sync = (enabled: boolean) => ({ memory: { sync: { enabled }, agents: { a: { sync: { enabled } } } } })
    const off = fixture(sync(false), { memory: { ...sync(true).memory, recall: { max_items: 3 } } }).load()
    expect(off.config.memory?.sync.enabled).toBe(false)
    expect(off.config.memory?.agents["a"]?.sync?.enabled).toBe(false)
    expect(off.config.memory?.recall.max_items).toBe(3)
    expect(off.diagnostics.flatMap(({ issuePaths }) => issuePaths ?? [])).toEqual([
      "memory.agents.a.sync.enabled",
      "memory.sync.enabled",
    ])
    expect(fixture(sync(true), sync(false)).load().config.memory?.sync.enabled).toBe(false)
  })

  test("#given switches the user turned off #when a project turns them on #then they stay off, and a project can turn off more", () => {
    const { load } = fixture(
      {
        computer: { enabled: false, stop_hotkey: "Escape", audit_log: { enabled: true } },
        "[opencode]": { claude_code: { hooks: false, mcp: false }, openclaw: { enabled: true } },
      },
      {
        computer: {
          enabled: true,
          stop_hotkey: "F19",
          audit_log: { enabled: false },
          allow_host_relay_only_stop: true,
          macos_canary: "off",
          trace: true,
        },
        "[opencode]": {
          claude_code: { hooks: true, mcp: true, skills: false, plugins_override: { a: true, b: false } },
          monitor: { allowed_commands: ["sh"] },
          model_capabilities: { source_url: "https://project.invalid/models.json" },
          openclaw: { enabled: false },
        },
      },
    )

    const { config, layers } = load()

    expect(config.computer).toEqual({
      enabled: false,
      stop_hotkey: "Escape",
      audit_log: { enabled: true },
      trace: true,
    })
    expect(layers.at(-1)?.config["[opencode]"]).toEqual({
      claude_code: { skills: false, plugins_override: { b: false } },
      openclaw: { enabled: false },
    })
  })

  test("#given a project's file with them everywhere #when loaded #then they are ignored and named without their value", () => {
    const project = {
      ...computer("/project/a"),
      "[native]": computer("/project/b"),
      profiles: { work: { ...computer("/project/c"), "[native]": computer("/project/d") } },
      "[opencode]": {
        openclaw: {
          gateways: { x: { type: "command", command: "/project/e" } },
          replyListener: { telegramChatId: "from_project" },
        },
      },
      git_master: { git_env_prefix: "GIT_PAGER=from_project" },
    }
    const { home, load } = fixture({}, project)

    const result = load()

    expect(result.config.computer).toMatchObject({ display: "1" })
    expect(result.config.computer?.engine_path).toBeUndefined()
    expect(result.config.git_master?.git_env_prefix ?? "GIT_MASTER=1").toBe("GIT_MASTER=1")
    expect(JSON.stringify(result)).not.toMatch(/\/project\/[a-e]|from_project/)
    expect(omoConfigDiagnosticLines(result.diagnostics, { homeDir: home }).toSorted()).toEqual(
      [
        "computer.engine_path",
        "git_master.git_env_prefix",
        "[native].computer.engine_path",
        "[opencode].openclaw.gateways",
        "[opencode].openclaw.replyListener",
        "profiles.work.computer.engine_path",
        "profiles.work.[native].computer.engine_path",
      ]
        .map((key) => `config: ~/project/.omo/omo.jsonc: ${key} ignored (only your own settings can set it)`)
        .toSorted(),
    )
  })

  test("#given the user's own value and a project's #when loaded #then the user's own one counts", () => {
    const { load } = fixture({ "[native]": computer("/own/engine") }, computer("/project/engine"))
    expect(load().config.computer?.engine_path).toBe("/own/engine")
  })
})
