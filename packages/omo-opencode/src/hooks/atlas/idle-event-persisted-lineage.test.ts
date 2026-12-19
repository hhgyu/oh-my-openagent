import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

import { clearBoulderState, readBoulderState, writeBoulderState } from "../../features/boulder-state"
import { _resetForTesting, registerAgentName, setSessionAgent } from "../../features/claude-code-session-state"
import type { BoulderState } from "../../features/boulder-state"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"

import { createAtlasHook } from "./index"
import * as sessionLastAgent from "./session-last-agent"

describe("atlas hook idle-event persisted lineage", () => {
  const MAIN_SESSION_ID = "ses_main_session"
  let testDirectory = ""
  let restoreLastAgent: () => void
  let promptCalls: Array<unknown> = []

  function writeIncompleteBoulder(overrides: Partial<BoulderState> = {}): void {
    const planPath = join(testDirectory, "test-plan.md")
    writeFileSync(planPath, "# Plan\n- [ ] Task 1\n- [ ] Task 2")

    const state: BoulderState = {
      active_plan: planPath,
      started_at: "2026-01-02T10:00:00Z",
      session_ids: [MAIN_SESSION_ID],
      plan_name: "test-plan",
      ...overrides,
    }

    writeBoulderState(testDirectory, state)
  }

  function createHook(
    parentSessionIDs?: Record<string, string | undefined>,
    messagesBySession?: Record<string, Array<{ info: { agent: string; providerID: string; modelID: string } }>>,
  ) {
    return createAtlasHook(
      unsafeTestValue<Parameters<typeof createAtlasHook>[0]>({
        directory: testDirectory,
        client: {
          session: {
            get: async (input: { path: { id: string } }) => ({
              data: {
                id: input.path.id,
                parentID: parentSessionIDs?.[input.path.id],
              },
            }),
            messages: async (input: { path: { id: string } }) => ({ data: messagesBySession?.[input.path.id] ?? [] }),
            prompt: async (input: unknown) => {
              promptCalls.push(input)
              return { data: {} }
            },
            promptAsync: async (input: unknown) => {
              promptCalls.push(input)
              return { data: {} }
            },
          },
        },
      }),
    )
  }

  beforeEach(() => {
    const readAgent = sessionLastAgent.getLastAgentFromSession
    const lookup = spyOn(sessionLastAgent, "getLastAgentFromSession").mockImplementation((id, client) =>
      readAgent(id, client, { isSqliteBackend: () => true }),
    )
    restoreLastAgent = () => lookup.mockRestore()
    testDirectory = join(tmpdir(), `atlas-persisted-lineage-${randomUUID()}`)
    mkdirSync(testDirectory, { recursive: true })
    promptCalls = []
    clearBoulderState(testDirectory)
    _resetForTesting()
    registerAgentName("atlas")
    registerAgentName("sisyphus")
  })

  afterEach(() => {
    restoreLastAgent()
    clearBoulderState(testDirectory)
    rmSync(testDirectory, { recursive: true, force: true })
    _resetForTesting()
  })

  test("does not inject continuation for untracked persisted descendant session without in-memory subagent state", async () => {
    // given
    const descendantSessionID = "ses_persisted_descendant"
    writeIncompleteBoulder({ agent: "atlas" })

    const hook = createHook(
      {
        [descendantSessionID]: MAIN_SESSION_ID,
      },
      {
        [descendantSessionID]: [{ info: { agent: "atlas", providerID: "openai", modelID: "gpt-5.4" } }],
      },
    )

    // when
    await hook.handler({
      event: {
        type: "session.idle",
        properties: { sessionID: descendantSessionID },
      },
    })

    // then
    expect(readBoulderState(testDirectory)?.session_ids).not.toContain(descendantSessionID)
    expect(promptCalls.length).toBe(0)
  })

  test("does not inject continuation for persisted appended descendant with mismatched agent", async () => {
    // given
    const descendantSessionID = "ses_persisted_mismatch"
    writeIncompleteBoulder({
      agent: "atlas",
      session_ids: [MAIN_SESSION_ID, descendantSessionID],
      session_origins: {
        [MAIN_SESSION_ID]: "direct",
        [descendantSessionID]: "appended",
      },
    })
    setSessionAgent(descendantSessionID, "sisyphus-junior")
    const hook = createHook(
      {
        [descendantSessionID]: MAIN_SESSION_ID,
      },
      {
        [descendantSessionID]: [{ info: { agent: "sisyphus-junior", providerID: "openai", modelID: "gpt-5.4" } }],
      },
    )

    // when
    await hook.handler({
      event: {
        type: "session.idle",
        properties: { sessionID: descendantSessionID },
      },
    })

    // then
    expect(promptCalls.length).toBe(0)
  })

  test("does not inject continuation for appended descendant when lineage cannot be proven", async () => {
    // given
    const descendantSessionID = "ses_unresolved_descendant"
    writeIncompleteBoulder({
      agent: "atlas",
      session_ids: [MAIN_SESSION_ID, descendantSessionID],
      session_origins: {
        [MAIN_SESSION_ID]: "direct",
        [descendantSessionID]: "appended",
      },
    })

    const hook = createAtlasHook(
      unsafeTestValue<Parameters<typeof createAtlasHook>[0]>({
        directory: testDirectory,
        client: {
          session: {
            get: async () => {
              throw new Error("session lookup failed")
            },
            messages: async () => ({
              data: [{ info: { agent: "atlas", providerID: "openai", modelID: "gpt-5.4" } }],
            }),
            prompt: async (input: unknown) => {
              promptCalls.push(input)
              return { data: {} }
            },
            promptAsync: async (input: unknown) => {
              promptCalls.push(input)
              return { data: {} }
            },
          },
        },
      }),
    )

    // when
    await hook.handler({
      event: {
        type: "session.idle",
        properties: { sessionID: descendantSessionID },
      },
    })

    // then
    expect(promptCalls.length).toBe(0)
  })

  test("#given appended descendant lineage and matching agent #when descendant idles #then atlas injects continuation", async () => {
    // given
    const descendantSessionID = "ses_appended_descendant_match"
    writeIncompleteBoulder({
      agent: "atlas",
      session_ids: [MAIN_SESSION_ID, descendantSessionID],
      session_origins: {
        [MAIN_SESSION_ID]: "direct",
        [descendantSessionID]: "appended",
      },
    })
    setSessionAgent(descendantSessionID, "atlas")

    const hook = createHook(
      {
        [descendantSessionID]: MAIN_SESSION_ID,
      },
      {
        [descendantSessionID]: [{ info: { agent: "atlas", providerID: "openai", modelID: "gpt-5.4" } }],
      },
    )

    // when
    await hook.handler({
      event: {
        type: "session.idle",
        properties: { sessionID: descendantSessionID },
      },
    })

    // then
    expect(promptCalls.length).toBe(1)
  })

  test("#given appended descendant lineage with sisyphus agent #when atlas owns boulder #then atlas still injects continuation", async () => {
    // given
    const descendantSessionID = "ses_appended_descendant_sisyphus"
    writeIncompleteBoulder({
      agent: "atlas",
      session_ids: [MAIN_SESSION_ID, descendantSessionID],
      session_origins: {
        [MAIN_SESSION_ID]: "direct",
        [descendantSessionID]: "appended",
      },
    })
    setSessionAgent(descendantSessionID, "sisyphus")

    const hook = createHook(
      {
        [descendantSessionID]: MAIN_SESSION_ID,
      },
      {
        [descendantSessionID]: [{ info: { agent: "sisyphus", providerID: "openai", modelID: "gpt-5.4" } }],
      },
    )

    // when
    await hook.handler({
      event: {
        type: "session.idle",
        properties: { sessionID: descendantSessionID },
      },
    })

    // then
    expect(promptCalls.length).toBe(1)
  })

  test("injects continuation for directly tracked child session even when ancestor is also tracked and child agent mismatches", async () => {
    // given
    const descendantSessionID = "ses_direct_child_tracked"
    writeIncompleteBoulder({
      agent: "atlas",
      session_ids: [MAIN_SESSION_ID, descendantSessionID],
      session_origins: {
        [MAIN_SESSION_ID]: "direct",
        [descendantSessionID]: "direct",
      },
    })

    const hook = createHook(
      {
        [descendantSessionID]: MAIN_SESSION_ID,
      },
      {
        [descendantSessionID]: [{ info: { agent: "sisyphus-junior", providerID: "openai", modelID: "gpt-5.4" } }],
      },
    )

    // when
    await hook.handler({
      event: {
        type: "session.idle",
        properties: { sessionID: descendantSessionID },
      },
    })

    // then
    expect(promptCalls.length).toBe(1)
  })
})
