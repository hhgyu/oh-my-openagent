import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildIdentityPaths, type RecallCandidate, RecallCorpusCache } from "@oh-my-opencode/memory-core"
import { OmoMemorySettingsSchema } from "@oh-my-opencode/omo-config-core"
import type { BoundMemorySession } from "../binding"
import { resolveRecallSettings } from "../config"
import { createKibitzerComponent, type KibitzerHost, type KibitzerPortRequest } from "./component"
import type { KibitzerChildStartInput } from "./contract"
import { createCountingSlot, createScriptedPort, type ScriptedPort } from "./test-support"

type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

const AGENT_RULES: Rule[] = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
]

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

interface Parent {
  readonly sessionRules?: readonly Rule[]
  readonly agentRules?: readonly Rule[]
  readonly unknownAgent?: boolean
  readonly directory?: string
}

async function harness(initial: Parent, beforeSlot: () => void = () => {}) {
  const root = await mkdtemp(join(tmpdir(), "omo-kibitzer-access-"))
  roots.push(root)
  let parent = initial
  const directory = () => join(root, parent.directory ?? "work")
  const paths = buildIdentityPaths(join(root, "home", ".omo", "memory"), "access-agent")
  const settings = OmoMemorySettingsSchema.parse({})
  const bound = (): BoundMemorySession => ({
    sessionID: "ses_parent",
    identity: "access-agent",
    paths,
    settings,
    directory: directory(),
    metadata: {},
  })
  const starts: KibitzerChildStartInput[] = []
  let port: ScriptedPort | undefined
  const requests: KibitzerPortRequest[] = []
  const host = {
    session: {
      get: async () => ({
        ...(parent.unknownAgent ? {} : { agent: "build" }),
        location: { directory: directory() },
        ...(parent.sessionRules === undefined ? {} : { permissions: parent.sessionRules }),
      }),
    },
    agent: {
      get: async () => ({ data: { permissions: parent.agentRules ?? AGENT_RULES } }),
    },
  } as unknown as KibitzerHost
  const component = createKibitzerComponent({
    host,
    env: {},
    home: join(root, "home"),
    binder: { resolve: async () => bound() } as never,
    stores: {} as never,
    corpusCache: new RecallCorpusCache(),
    logger: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as never,
    now: () => 0,
    createWakeSlot: () => {
      const slot = createCountingSlot()
      return {
        ...slot,
        acquire: async (signal: AbortSignal) => {
          beforeSlot()
          return slot.acquire(signal)
        },
      }
    },
    createPort: (request) => {
      requests.push(request)
      const scripted = createScriptedPort(request)
      port = scripted
      return {
        ...scripted,
        start: (input) => {
          starts.push(input)
          return scripted.start(input)
        },
      }
    },
  })
  let offers = 0
  return {
    starts,
    sessionModel: () => requests[0]?.sessionModel?.(),
    context: (model: { providerID: string; id: string }) =>
      component.onContext({ sessionID: "ses_parent", tools: {}, messages: [], model } as never),
    /** The child of the first start. */
    child() {
      if (port === undefined) throw new Error("no child port was created")
      return port.started(1)
    },
    reparent: (next: Parent) => {
      parent = next
    },
    async wake() {
      const candidate: RecallCandidate = { path: `note-${++offers}.md`, description: "n", excerpt: "n", score: 1 }
      const recall = resolveRecallSettings(settings, "access-agent")
      return component.offer(bound(), [candidate], new Set(), recall)
    },
    settled: () => component.whenIdle(),
    async judged(childID: string, action: string) {
      const evaluation = { sessionID: childID, action, effect: "allow" as "allow" | "deny" | "ask" }
      await component.onPermission(evaluation)
      return evaluation.effect
    },
    close: () => component.close(),
  }
}

const fileRules = (input: KibitzerChildStartInput | undefined) =>
  (input?.permissions ?? []).filter((rule) => rule.action === "read" || rule.action === "grep")

describe("kibitzer child file access (OpenCode 2)", () => {
  test("#given a parent that may read #when the child starts #then it gets the parent's file rules with ask denied", async () => {
    const f = await harness({ sessionRules: [{ action: "read", resource: "secrets/*", effect: "deny" }] })

    await f.wake()

    expect(f.starts[0]?.permissions?.[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
    expect(fileRules(f.starts[0])).toEqual([
      { action: "read", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "deny" },
      { action: "read", resource: "secrets/*", effect: "deny" },
      { action: "grep", resource: "*", effect: "allow" },
    ])
    expect(f.starts[0]?.prompt).toContain('name="grep"')
    await f.close()
  })

  const closed: ReadonlyArray<readonly [string, Parent]> = [
    ["a parent with no known agent", { unknownAgent: true }],
    ["a parent whose session denies everything", { sessionRules: [{ action: "*", resource: "*", effect: "deny" }] }],
    ["a parent that would have to be asked", { agentRules: [{ action: "*", resource: "*", effect: "ask" }] }],
    [
      "a parent whose deny spells the file actions with ?",
      {
        sessionRules: [
          { action: "rea?", resource: "*", effect: "deny" },
          { action: "gr?p", resource: "*", effect: "deny" },
        ],
      },
    ],
    [
      "a parent whose deny names a file action with an optional tail",
      {
        sessionRules: [
          { action: "read", resource: "*", effect: "deny" },
          { action: "grep *", resource: "*", effect: "deny" },
        ],
      },
    ],
    ["a parent working where memory and sign-ins lie", { directory: "home" }],
  ]
  for (const [name, parent] of closed) {
    test(`#given ${name} #when the child starts #then it has no file tools`, async () => {
      const f = await harness(parent)

      await f.wake()

      expect(f.starts[0]?.permissions?.[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
      expect(fileRules(f.starts[0]).filter((rule) => rule.effect !== "deny")).toEqual([])
      expect(f.starts[0]?.prompt).not.toContain('name="grep"')
      await f.close()
    })
  }

  // The host ignores the letter case of an action on Windows only.
  const caseIgnored = process.platform === "win32"
  const otherCase: ReadonlyArray<readonly [string, Rule[], boolean]> = [
    [
      "denies the file actions",
      [
        { action: "READ", resource: "*", effect: "deny" },
        { action: "GREP", resource: "*", effect: "deny" },
      ],
      !caseIgnored,
    ],
    [
      "allows a file action after it was denied",
      [
        { action: "*", resource: "*", effect: "deny" },
        { action: "READ", resource: "*", effect: "allow" },
      ],
      caseIgnored,
    ],
  ]
  for (const [name, sessionRules, allowed] of otherCase) {
    test(`#given a parent rule in another letter case that ${name} #when the child starts #then it counts only where the host ignores case`, async () => {
      const f = await harness({ sessionRules })

      await f.wake()

      expect(fileRules(f.starts[0]).some((rule) => rule.effect === "allow")).toBe(allowed)
      await f.close()
    })
  }

  test("#given a resident child #when the parent loses file access #then the next wake starts a child without it", async () => {
    const f = await harness({})
    await f.wake()
    const first = await f.child()
    first.finish()
    await f.settled()

    f.reparent({ sessionRules: [{ action: "*", resource: "*", effect: "deny" }] })
    await f.wake()

    expect(f.starts).toHaveLength(2)
    expect(first.disposed).toBe(true)
    expect(fileRules(f.starts[1]).filter((rule) => rule.effect !== "deny")).toEqual([])
    await f.close()
  })

  test("#given a running child #when the parent loses file access #then the child's next file call is denied", async () => {
    const f = await harness({})
    await f.wake()
    const child = await f.child()
    expect(await f.judged(child.sessionID, "read")).toBe("allow")

    f.reparent({ sessionRules: [{ action: "read", resource: "*", effect: "deny" }] })

    expect(await f.judged(child.sessionID, "read")).toBe("deny")
    expect(await f.judged(child.sessionID, "grep")).toBe("deny")
    expect(await f.judged(child.sessionID, "nudge")).toBe("allow")
    expect(await f.judged("ses_parent", "read")).toBe("allow")
    child.finish()
    await f.close()
  })

  test.each([
    ["a first child", false],
    ["a follow-up", true],
  ])(
    "#given %s waiting for its machine slot #when the parent loses file access meanwhile #then the turn runs without it",
    async (_name, resident) => {
      let loseAccess = false
      let reparent = () => {}
      const f = await harness({}, () => {
        if (loseAccess) reparent()
      })
      reparent = () => f.reparent({ sessionRules: [{ action: "*", resource: "*", effect: "deny" }] })
      if (resident) {
        await f.wake()
        ;(await f.child()).finish()
        await f.settled()
      }

      loseAccess = true
      await f.wake()

      expect(f.starts).toHaveLength(resident ? 2 : 1)
      expect(fileRules(f.starts.at(-1)).filter((rule) => rule.effect !== "deny")).toEqual([])
      expect(f.starts.at(-1)?.prompt).not.toContain('name="grep"')
      await f.close()
    },
  )

  test("#given a parent request on some model #when the judge's port asks for the session's model #then it gets that model", async () => {
    const f = await harness({})
    f.context({ providerID: "custom", id: "mine" })

    await f.wake()

    expect(await f.sessionModel()).toBe("custom/mine")
    await f.close()
  })
})
