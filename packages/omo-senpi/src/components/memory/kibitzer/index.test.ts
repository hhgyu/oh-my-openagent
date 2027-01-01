import { describe, expect, onTestFinished, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { acquireRecallWakeLease, RecallLedger, RecallWakeBusyError } from "@oh-my-opencode/memory-core"
import type { OmoConfig } from "@oh-my-opencode/omo-config-core"
import type { ChildSpec, RunnerOutcome } from "@oh-my-opencode/senpi-task"
import type { MemoryIdentityContext } from "../context"
import { memorySettings } from "../memory.test-support"
import { GATE_SURFACE_HASH } from "../recall-drain"
import { RECALL_CUSTOM_TYPE } from "../recall-session-read"
import { kibitzerSidecarSessionDir } from "./index"
import { harness, registry, SESSION_A, SESSION_B } from "./index.test-support"
import { GATE_ENTRY_TYPE, NUDGED_ENTRY_TYPE } from "./notice"
import { kibitzerSidecarOwnerLockPath, kibitzerWakesFile, type KibitzerWakeRecord } from "./observe"
import { KIBITZER_SIDECAR_TOOL_NAMES } from "./sidecar-prompt"
import { withinMs } from "./sidecar.test-support"
import { sessionOf } from "./tools/test-support"

const K8S = "reference/kubernetes-rollouts.md"
const HELM = "reference/helm-values.md"
const ISTIO = "reference/istio-retries.md"
const HINT = "Drain nodes before a rollout."
const completed: RunnerOutcome = { status: "completed", finalResponse: "", model: "omo-mock/mock-1" }

function prompt(text: string): unknown {
  return { type: "before_agent_start", prompt: text, systemPrompt: "BASE" }
}

function eventsOf(envelope: string): Array<{ cursor: number; kind: string }> {
  return [...envelope.matchAll(/<event cursor="(\d+)" kind="([a-z_]+)"/g)].map((match) => ({
    cursor: Number(match[1]),
    kind: match[2] ?? "",
  }))
}

/** The session's `wakes.ndjson`, parsed, from the directory the child transcript is written to. */
async function wakesOf(context: MemoryIdentityContext, sessionId: string): Promise<KibitzerWakeRecord[]> {
  const text = await readFile(kibitzerWakesFile(context.identityPaths.recall, sessionId), "utf8")
  return text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as KibitzerWakeRecord)
}

describe("kibitzerSidecarSessionDir", () => {
  test("#given distinct parent session ids #when their sidecar directories are derived #then each is URL-safe base64 of the id, unpadded, under recall/sidecars", () => {
    expect(kibitzerSidecarSessionDir("/state/recall", "parent-1")).toBe(
      join("/state/recall", "sidecars", "cGFyZW50LTE"),
    )
    const ids = ["parent-1", "parent-2", "a/b?c", "a_b-c", "세션", "x".repeat(70)]
    const dirs = ids.map((id) => kibitzerSidecarSessionDir("/state/recall", id))
    expect(new Set(dirs).size).toBe(ids.length)
    for (const dir of dirs) expect(dir.slice(join("/state/recall", "sidecars").length + 1)).toMatch(/^[A-Za-z0-9_-]+$/)
  })
})

describe("createKibitzerComposition", () => {
  test.each([true, false, undefined])(
    "#given a host session whose project trust is %p #when the sidecar child starts #then its spec carries that decision",
    async (projectTrusted) => {
      // given
      const f = await harness({}, projectTrusted === undefined ? {} : { projectTrusted })
      f.script(SESSION_A, [K8S])
      const started = f.nextChild()

      // when
      await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
      const child = await started
      child.settle(completed)
      await f.composition.whenIdle()

      // then
      expect(f.specs[0]?.projectTrusted).toBe(projectTrusted === true)
    },
  )

  test.each([false, undefined])(
    "#given an idle child of a trusted project #when a later hook reports %p #then the next wake runs an untrusted replacement",
    async (decision) => {
      // given
      const host: { projectTrusted?: boolean } = { projectTrusted: true }
      const f = await harness({}, host)
      f.script(SESSION_A, [K8S])
      const started = f.nextChild()
      await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
      const trusted = await started
      trusted.settle(completed)
      await f.composition.whenIdle()

      // when
      host.projectTrusted = decision
      f.script(SESSION_A, [HELM])
      const replaced = f.nextChild()
      await f.dispatch("before_agent_start", prompt("which helm values do we pin"), SESSION_A, 2)
      const replacement = await withinMs(replaced, "the replacement child")
      replacement.settle(completed)
      await f.composition.whenIdle()

      // then
      expect(trusted.disposed).toBe(true)
      expect(trusted.followUps).toHaveLength(0)
      expect(f.specs.map((spec) => spec.projectTrusted)).toEqual([true, false])
    },
  )

  test("#given a running child of a trusted project #when a later hook reports no trust #then that child is ended without waiting for a wake", async () => {
    // given
    const host = { projectTrusted: true }
    const f = await harness({}, host)
    f.script(SESSION_A, [K8S])
    const started = f.nextChild()
    await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
    const trusted = await started

    // when
    host.projectTrusted = false
    await f.dispatch(
      "tool_result",
      { toolName: "read", toolCallId: "call-1", content: [{ type: "text", text: "replicas: 3" }] },
      SESSION_A,
      2,
    )
    await withinMs(f.composition.whenIdle(), "the replaced child to end")

    // then
    expect(trusted.aborts).toBe(1)
    expect(trusted.disposed).toBe(true)
  })

  test("#given two main sessions bound to one identity #when their hooks fire #then each session owns exactly one resident sidecar and the identity owns none", async () => {
    const f = await harness()
    f.script(SESSION_A, [K8S])
    f.script(SESSION_B, [HELM])

    const startedA = f.nextChild()
    await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
    const childA = await startedA
    await f.dispatch(
      "tool_call",
      { toolName: "read", toolCallId: "call-1", input: { path: "deploy/rollout.yaml" } },
      SESSION_A,
      2,
    )
    await f.dispatch(
      "tool_result",
      { toolName: "read", toolCallId: "call-1", content: [{ type: "text", text: "replicas: 3" }] },
      SESSION_A,
      3,
    )
    const startedB = f.nextChild()
    await f.dispatch("before_agent_start", prompt("which helm values do we pin"), SESSION_B, 1)
    const childB = await startedB
    await f.dispatch("tool_call", { toolName: "read", input: { path: "README.md" } }, "unbound-session", 1)
    childA.settle(completed)
    childB.settle(completed)
    await f.composition.whenIdle()

    expect(f.specs.map((spec) => spec.taskId)).toEqual([`kibitzer-${SESSION_A}-1`, `kibitzer-${SESSION_B}-1`])
    expect(f.composition.activeSessions()).toEqual([SESSION_A, SESSION_B])
    expect(f.children).toHaveLength(2)
    // Three hooks on session A, one child: the repeated candidate never wakes it a second time.
    expect(childA.steers).toHaveLength(0)
    expect(childA.followUps).toHaveLength(0)
    expect(childB.input.sessionId).toBe(SESSION_B)
    const [specA, specB] = f.specs
    expect(specA?.sessionDir).toBe(kibitzerSidecarSessionDir(f.context.identityPaths.recall, SESSION_A))
    expect(specB?.sessionDir).toBe(kibitzerSidecarSessionDir(f.context.identityPaths.recall, SESSION_B))
    expect(specA?.cwd).toBe(f.root)
    expect(specA?.toolAllowlist).toEqual([...KIBITZER_SIDECAR_TOOL_NAMES])
    expect(specA?.memberScopedTools?.map((tool) => tool.name)).toEqual([...KIBITZER_SIDECAR_TOOL_NAMES])
    // The registry the child threads into its session is the one captured synchronously at the hook.
    expect(specA?.modelRegistry).toBe(registry as unknown as ChildSpec["modelRegistry"])
    expect(specA?.selectedModel).toBe("omo-mock/mock-1")
    // Observability: one `wakes.ndjson` line per settled wake, in the directory the child transcript lives in,
    // and the live session's directory is owned through its lock for as long as the sidecar exists.
    for (const [sessionId, spec] of [
      [SESSION_A, specA],
      [SESSION_B, specB],
    ] as const) {
      expect(kibitzerWakesFile(f.context.identityPaths.recall, sessionId)).toBe(
        join(spec?.sessionDir ?? "", "wakes.ndjson"),
      )
      const wakes = await wakesOf(f.context, sessionId)
      expect(
        wakes.map((record) => [record.sessionId, record.wake, record.status, record.model, record.diagnostic]),
      ).toEqual([[sessionId, 1, "completed", "omo-mock/mock-1", false]])
      // Both wakes were seeded at the prompt (cursor 1); the later hooks on session A carried no new candidate and never joined the turn.
      expect(wakes[0]?.cursors).toEqual({ first: 1, last: 1 })
      expect(existsSync(kibitzerSidecarOwnerLockPath(f.context.identityPaths.locks, sessionId))).toBe(true)
    }
    expect(f.pi.entries.filter((entry) => entry.customType === GATE_ENTRY_TYPE)).toEqual([])
    expect(f.warnings).toEqual([])
  })

  test.each([
    ["with tools of its own and no file access", { activeTools: ["dori_link", "memory"] }],
    ["whose user is asked for every file", { permissionPreset: "ask" }],
    ["with a preset omo does not know", { permissionPreset: "something-new" }],
    ["without a permission system", { permissionPreset: undefined }],
    ["with a policy of its own", { session: { grants: new Set(["skills"]) } }],
    ["on an engine that tells nothing about it", { session: undefined }],
    ["that names no working directory", { directories: () => ({ agentDir: "/agent" }) }],
    ["that names no agent directory", { directories: (root: string) => ({ cwd: root }) }],
    ["that does not say where its transcripts are", { hidesSessionDir: true }],
    ["that works in another directory", { directories: () => ({ agentDir: "/agent", cwd: "/elsewhere" }) }],
  ])(
    "#given a session %s #when its sidecar starts #then it has no file tools, and memory and nudge stay",
    async (_name, session) => {
      const f = await harness({}, session)
      f.script(SESSION_A, [K8S])
      const started = f.nextChild()
      await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
      const child = await started
      child.settle(completed)
      await f.composition.whenIdle()

      const [spec] = f.specs
      expect(spec?.toolAllowlist).toEqual(["session_entries", "memory", "nudge"])
      expect(spec?.memberScopedTools?.map((tool) => tool.name)).toEqual(["session_entries", "memory", "nudge"])
      expect(child.input.prompt).toContain('<tool name="memory"')
      expect(child.input.prompt).not.toMatch(/<tool name="(read|grep)"/)
    },
  )

  test("#given planted text in another identity's memory and outside the workspace #when the sidecar reads, searches and asks its memory #then none of it comes out anywhere", async () => {
    const f = await harness({ recall: { ...memorySettings().recall, tool_budget: 50 } })
    const outside = await mkdtemp(join(tmpdir(), "omo-kibitzer-outside-"))
    onTestFinished(() => rm(outside, { recursive: true, force: true }))
    const foreign = "memory/agents/somebody-else/repo/notes/private.md"
    for (const [path, text] of [
      [join(f.root, foreign), "PLANTED_FOREIGN"],
      [join(outside, "private.md"), "PLANTED_OUTSIDE"],
      [join(f.root, "src/open.md"), "PLAIN_TEXT"],
    ] as const) {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, text)
    }
    await symlink(outside, join(f.root, "src/link"), "junction")
    f.script(SESSION_A, [K8S])
    const started = f.nextChild()
    await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
    const child = await started

    const paths = [
      foreign,
      join(f.root, foreign),
      "src/link/private.md",
      join(outside, "private.md"),
      "../private.md",
      ".",
      "src",
    ]
    const calls: (readonly [string, Record<string, unknown>])[] = [
      ["read", { path: "src/open.md" }],
      ["grep", { pattern: "PL" }],
      ...paths.flatMap((path) => [["read", { path }] as const, ["grep", { pattern: "PLANTED", path }] as const]),
      ["memory", { operation: "search", query: "PLANTED private" }],
      ["memory", { operation: "read", path: `../../somebody-else/repo/notes/private.md` }],
    ]
    const outputs: string[] = []
    for (const [name, params] of calls) {
      const tool = child.input.tools.find((entry) => entry.name === name)
      if (tool === undefined) throw new Error(`no ${name} tool`)
      outputs.push(
        JSON.stringify(
          await tool.execute(
            `call-${outputs.length}`,
            params as never,
            undefined,
            undefined,
            sessionOf(child.input.tools),
          ),
        ),
      )
    }
    child.settle(completed)
    await f.composition.whenIdle()

    expect(outputs[0]).toContain("PLAIN_TEXT")
    expect(outputs[1]).toContain("PLAIN_TEXT")
    const everything = JSON.stringify([outputs, child.input.prompt, f.pi.entries, f.pi.messages, f.warnings])
    expect(everything).not.toMatch(/PLANTED_(FOREIGN|OUTSIDE)/)
  })

  const onlySessionModel = { categories: {}, sessionModel: { provider: "omo-mock", id: "mock-1" } }

  test("#given a session whose only provider serves no recall category and no opt-in #when its hooks fire #then its model is not used", async () => {
    const f = await harness({}, onlySessionModel)
    f.script(SESSION_A, [K8S])

    await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
    await f.composition.whenIdle()

    expect(f.specs).toEqual([])
    expect(f.pi.entries.filter((entry) => entry.customType === "omo-kibitzer:unavailable")).toEqual([
      expect.objectContaining({ data: expect.not.objectContaining({ cause: "session_model" }) }),
    ])
  })

  test("#given the same session with the fallback opted in #when its hooks fire #then its own model judges and one notice says so", async () => {
    const recall = { ...memorySettings().recall, session_model_fallback: true }
    const f = await harness({ recall }, onlySessionModel)
    f.script(SESSION_A, [K8S])
    const started = f.nextChild()
    await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
    const child = await started
    child.settle(completed)
    await f.composition.whenIdle()

    expect(f.specs.map((spec) => spec.selectedModel)).toEqual(["omo-mock/mock-1"])
    expect(f.pi.entries.filter((entry) => entry.customType === "omo-kibitzer:unavailable")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ category: "quick", cause: "session_model", model: "omo-mock/mock-1" }),
      }),
    ])
  })

  function fallbackSession() {
    const recall = { ...memorySettings().recall, session_model_fallback: true }
    const host = { categories: {} as OmoConfig["categories"], sessionModel: { provider: "omo-mock", id: "mock-1" } }
    return { recall, host }
  }

  test.each([
    ["the parent moved to another model", ["omo-mock/mock-1", "omo-mock/mock-2"]],
    ["quick became available", ["omo-mock/mock-1", "omo-mock/mock-2"]],
    ["the fallback was turned off", ["omo-mock/mock-1"]],
    ["recall moved to a category with no model", ["omo-mock/mock-1"]],
    ["recall moved to a category with a model", ["omo-mock/mock-1", "omo-mock/mock-2"]],
  ])(
    "#given a resident judge on the session's model #when %s #then the next wake does not run on the old one",
    async (change, models) => {
      const { recall, host } = fallbackSession()
      const f = await harness({ recall }, host)
      f.script(SESSION_A, [K8S])
      const started = f.nextChild()
      await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
      const first = await started
      first.settle(completed)
      await f.composition.whenIdle()

      if (change === "the parent moved to another model") host.sessionModel = { provider: "omo-mock", id: "mock-2" }
      if (change === "quick became available") host.categories = { quick: { model: "omo-mock/mock-2" } }
      if (change === "the fallback was turned off") recall.session_model_fallback = false
      if (change === "recall moved to a category with no model") recall.category = "custom"
      if (change === "recall moved to a category with a model") {
        host.categories = { custom: { model: "omo-mock/mock-2" } }
        recall.category = "custom"
      }
      f.script(SESSION_A, [HELM])
      const replacement = models.length > 1 ? f.nextChild() : undefined
      await f.dispatch("tool_call", { toolName: "read", input: { path: "deploy/values.yaml" } }, SESSION_A, 2)
      ;(await replacement)?.settle(completed)
      await f.composition.whenIdle()

      expect(f.specs.map((spec) => spec.selectedModel)).toEqual(models)
      expect(first.followUps).toEqual([])
      expect(first.disposed).toBe(true)
    },
  )

  test("#given a running judge on the session's model #when the parent moved to another model #then the next candidates go to a fresh judge", async () => {
    const { recall, host } = fallbackSession()
    const f = await harness({ recall }, host)
    f.script(SESSION_A, [K8S])
    const started = f.nextChild()
    await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
    const first = await started

    host.sessionModel = { provider: "omo-mock", id: "mock-2" }
    f.script(SESSION_A, [HELM])
    const replacement = f.nextChild()
    await f.dispatch("tool_call", { toolName: "read", input: { path: "deploy/values.yaml" } }, SESSION_A, 2)
    ;(await replacement).settle(completed)
    await f.composition.whenIdle()

    expect(f.specs.map((spec) => spec.selectedModel)).toEqual(["omo-mock/mock-1", "omo-mock/mock-2"])
    expect(first.steers).toEqual([])
  })

  test("#given recall disabled or an unbound session #when hooks fire #then no sidecar is created and nothing is collected", async () => {
    const f = await harness({ recall: { ...memorySettings().recall, enabled: false } })
    f.script(SESSION_A, [K8S])

    await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
    await f.dispatch("tool_call", { toolName: "read", input: { path: "deploy/rollout.yaml" } }, SESSION_A, 2)
    await f.dispatch("tool_call", { toolName: "read", input: { path: "deploy/rollout.yaml" } }, "unbound-session", 2)
    await f.composition.whenIdle()

    expect(f.composition.activeSessions()).toEqual([])
    expect(f.specs).toEqual([])
    expect(f.collections).toEqual([])
    expect(f.warnings).toEqual([])
  })

  test("#given a host that disposes the ctx when each handler returns (disposed context) #when prompt, tool_call and tool_result fire #then every event was captured synchronously and the seed carries all of them", async () => {
    const f = await harness()
    f.script(SESSION_A, [])

    await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
    await f.dispatch(
      "tool_call",
      {
        toolName: "eval",
        toolCallId: "call-1",
        input: { code: "x".repeat(90_000), summary: "list rollout manifests" },
      },
      SESSION_A,
      2,
    )
    await f.dispatch(
      "tool_result",
      {
        toolName: "eval",
        toolCallId: "call-1",
        content: [{ type: "text", text: "deploy/rollout.yaml\ndeploy/canary.yaml" }],
      },
      SESSION_A,
      3,
    )
    // Only now does a memory match appear; the wake must still carry everything captured before it.
    f.script(SESSION_A, [K8S])
    const started = f.nextChild()
    await f.dispatch(
      "tool_call",
      { toolName: "read", toolCallId: "call-2", input: { path: "deploy/rollout.yaml" } },
      SESSION_A,
      4,
    )
    const child = await started

    // The branch alternates user/assistant turns, so each hook that reveals a new assistant message
    // emits it once ahead of its own event.
    expect(eventsOf(child.input.prompt)).toEqual([
      { cursor: 1, kind: "prompt" },
      { cursor: 2, kind: "assistant" },
      { cursor: 2, kind: "tool_call" },
      { cursor: 3, kind: "tool_result" },
      { cursor: 4, kind: "assistant" },
      { cursor: 4, kind: "tool_call" },
    ])
    expect(child.input.prompt).toContain("how do we handle kubernetes rollouts")
    expect(child.input.prompt).toContain("turn 3")
    expect(child.input.prompt).toContain("list rollout manifests")
    expect(child.input.prompt).not.toContain("x".repeat(500))
    expect(child.input.prompt).toContain("deploy/canary.yaml")
    // The prompt carries its own text as a planner hint; tool calls carry the harvested argument window.
    expect(f.collections.map((entry) => entry.extraTexts)).toEqual([
      ["how do we handle kubernetes rollouts"],
      ["list rollout manifests"],
      ["list rollout manifests", "rollout.yaml", "rollout", "yaml"],
    ])
    expect(f.warnings).toEqual([])
  })

  test("#given a resident child that nudges #when its turn settles #then the nudge is ledger-marked, steered into the running turn once at a tool boundary, and the accepted cooldown parks the third wake", async () => {
    const f = await harness()
    f.script(SESSION_A, [K8S])

    const started = f.nextChild()
    await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
    const child = await started
    expect((await child.nudge(K8S, HINT)).isError).not.toBe(true)
    child.settle(completed)
    await f.composition.whenIdle()

    // Accept time: the ledger already holds the path before anything is steered.
    const ledger = new RecallLedger(f.context.identityPaths.recallLedger)
    expect(await ledger.surfacedPaths(SESSION_A)).toEqual(new Set([K8S]))
    const ledgerFile = JSON.parse(
      await readFile(join(f.context.identityPaths.recallLedger, `${SESSION_A}.json`), "utf8"),
    ) as { surfaced: Record<string, { hash: string }> }
    expect(ledgerFile.surfaced[K8S]?.hash).toBe(GATE_SURFACE_HASH)
    // The main turn is running but executes no tool, so a steer now would start an extra assistant
    // turn after its answer: delivery holds the nudge and the next tool_result steers it.
    expect(f.pi.messages).toHaveLength(0)
    await f.dispatch("tool_result", { toolName: "read", content: [{ type: "text", text: "ok" }] }, SESSION_A, 2)
    await f.composition.whenIdle()
    expect(f.pi.messages).toHaveLength(1)
    expect(f.pi.messages[0]?.options).toEqual({ deliverAs: "steer" })
    expect(f.pi.messages[0]?.message).toMatchObject({ customType: RECALL_CUSTOM_TYPE, display: false })
    expect(String(f.pi.messages[0]?.message.content)).toContain(HINT)
    const nudged = f.pi.entries.filter((entry) => entry.customType === NUDGED_ENTRY_TYPE)
    expect(nudged).toHaveLength(1)
    expect(nudged[0]?.data).toEqual({ version: 1, nudges: [{ path: K8S, hint: HINT }], via: "steer" })

    // Second accepted wake inside the window, while that tool call executes: steered at accept time.
    f.script(SESSION_A, [HELM])
    const revived = f.nextFollowUp()
    await f.dispatch(
      "tool_call",
      { toolName: "read", toolCallId: "call-helm", input: { path: "charts/values.yaml" } },
      SESSION_A,
      3,
    )
    await revived
    expect(child.followUps).toHaveLength(1)
    expect((await child.nudge(HELM, "Pin chart versions in values.")).isError).not.toBe(true)
    child.settle(completed)
    await f.composition.whenIdle()
    expect(await ledger.surfacedPaths(SESSION_A)).toEqual(new Set([K8S, HELM]))
    expect(f.pi.messages).toHaveLength(2)

    // Third fresh candidate: two accepted wakes in ten minutes, so the sidecar buffers without a turn.
    f.script(SESSION_A, [ISTIO])
    await f.dispatch("tool_call", { toolName: "read", input: { path: "mesh/retries.yaml" } }, SESSION_A, 4)
    await f.composition.whenIdle()
    expect(child.followUps).toHaveLength(1)
    expect(child.steers).toHaveLength(0)
    expect(f.specs).toHaveLength(1)
    expect(await ledger.surfacedPaths(SESSION_A)).toEqual(new Set([K8S, HELM]))
    expect(f.warnings).toEqual([])
  })

  test("#given a running wake holding the machine slot #when the session shuts down (shutdown no recreation) #then the child is aborted and disposed, the lease is released, and a racing offer starts nothing", async () => {
    const f = await harness({ recall: { ...memorySettings().recall, max_concurrent_wakes: 1 } })
    f.script(SESSION_A, [K8S])
    const locks = f.context.identityPaths.locks

    const started = f.nextChild()
    await f.dispatch("before_agent_start", prompt("how do we handle kubernetes rollouts"), SESSION_A, 1)
    const child = await started
    // The wake holds the only slot, and this live process is never reclaimed as a dead owner.
    await expect(acquireRecallWakeLease(locks, { maxConcurrent: 1, waitTimeoutMs: 0 })).rejects.toBeInstanceOf(
      RecallWakeBusyError,
    )

    // An offer still collecting while the session goes away must find a disposed sidecar, not seed a new child.
    f.script(SESSION_A, [HELM])
    const release = f.holdNextCollection()
    await f.dispatch("tool_call", { toolName: "read", input: { path: "charts/values.yaml" } }, SESSION_A, 2)
    await withinMs(f.composition.onSessionShutdown(SESSION_A), "session shutdown")
    release()
    await f.composition.whenIdle()

    expect(child.aborts).toBe(1)
    expect(child.disposed).toBe(true)
    expect(f.composition.activeSessions()).toEqual([])
    expect(f.specs).toHaveLength(1)
    expect(f.pi.messages).toEqual([])
    const lease = await acquireRecallWakeLease(locks, { maxConcurrent: 1, waitTimeoutMs: 0 })
    expect(await lease.release()).toBe(true)
    // The cancelled wake is the session's one audit line, durable before shutdown resolved; the directory lock is gone with the session.
    expect(
      (await wakesOf(f.context, SESSION_A)).map((record) => [
        record.wake,
        record.status,
        record.cause,
        record.diagnostic,
      ]),
    ).toEqual([[1, "cancelled", "shutdown", false]])
    expect(existsSync(kibitzerSidecarOwnerLockPath(locks, SESSION_A))).toBe(false)
    expect(existsSync(kibitzerSidecarSessionDir(f.context.identityPaths.recall, SESSION_A))).toBe(true)

    // The host releases the binding with the session: a late hook for the old id creates nothing.
    f.sessions.delete(SESSION_A)
    await f.dispatch("tool_call", { toolName: "read", input: { path: "charts/values.yaml" } }, SESSION_A, 3)
    await f.composition.whenIdle()
    expect(f.specs).toHaveLength(1)
    expect(f.composition.activeSessions()).toEqual([])
    expect(f.warnings).toEqual([])
  })
})
