import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { testOpenCodeStorage } from "../../../../../test-env"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { resetSqliteBackendCache } from "../../shared/opencode-storage-detection"
import { resetVersionCache, setVersionCache } from "../../shared/opencode-version"
import { getContinuationState } from "./continuation-state"

const testDirs: string[] = []

const TEST_MESSAGE_STORAGE = join(testOpenCodeStorage, "message")

beforeEach(() => {
  setVersionCache("1.0.0")
  resetSqliteBackendCache()
})

afterEach(() => {
  resetVersionCache()
  resetSqliteBackendCache()
  while (testDirs.length > 0) {
    const dir = testDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

function createTempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "omo-run-json-backend-"))
  testDirs.push(directory)
  return directory
}

function writeJsonMessage(sessionID: string, fileName: string, agent: string): void {
  const messageDir = join(TEST_MESSAGE_STORAGE, sessionID)
  mkdirSync(messageDir, { recursive: true })
  if (!testDirs.includes(messageDir)) testDirs.push(messageDir)
  writeFileSync(
    join(messageDir, fileName),
    JSON.stringify({
      agent,
      model: { providerID: "openai", modelID: "gpt-5.4" },
      time: { created: fileName.includes("002") ? 200 : 100 },
    }),
    "utf-8",
  )
}

describe("getContinuationState JSON backend descendant coverage", () => {
  test("returns active boulder for explicitly tracked appended descendant on JSON message storage backend", async () => {
    // given
    const directory = createTempDir()
    const plansDir = join(directory, ".omo", "plans")
    mkdirSync(plansDir, { recursive: true })
    const planPath = join(plansDir, "json-descendant-plan.md")
    writeFileSync(planPath, "- [ ] unfinished task\n", "utf-8")
    mkdirSync(join(directory, ".omo"), { recursive: true })
    writeFileSync(
      join(directory, ".omo", "boulder.json"),
      JSON.stringify({
        active_plan: planPath,
        started_at: new Date().toISOString(),
        session_ids: ["ses_root_session", "ses_child_session"],
        session_origins: {
          ses_root_session: "direct",
          ses_child_session: "appended",
        },
        plan_name: "json-descendant-plan",
        agent: "atlas",
      }),
      "utf-8",
    )
    writeJsonMessage("ses_child_session", "msg_001.json", "atlas")
    writeJsonMessage("ses_child_session", "msg_002.json", "compaction")

    // when
    const state = await getContinuationState(directory, "ses_child_session", {
      session: {
        messages: async () => ({ data: [] }),
        get: async ({ path }: { path: { id: string } }) => ({
          data: {
            id: path.id,
            parentID: path.id === "ses_child_session" ? "ses_root_session" : undefined,
          },
        }),
      },
    } as never)

    // then
    expect(state.hasActiveBoulder).toBe(true)
  })

  test("#given the boulder plan has no countable tasks #when continuation state is read for its direct session #then no boulder continuation is active", async () => {
    // given
    const directory = createTempDir()
    const plansDir = join(directory, ".omo", "plans")
    mkdirSync(plansDir, { recursive: true })
    const planPath = join(plansDir, "prose-plan.md")
    writeFileSync(planPath, "# Plan\nProse only, no checkboxes.\n", "utf-8")
    writeFileSync(
      join(directory, ".omo", "boulder.json"),
      JSON.stringify({
        active_plan: planPath,
        started_at: new Date().toISOString(),
        session_ids: ["ses_root_session"],
        session_origins: { ses_root_session: "direct" },
        plan_name: "prose-plan",
        agent: "atlas",
      }),
      "utf-8",
    )

    // when
    const state = await getContinuationState(directory, "ses_root_session", {
      session: { get: async () => ({ data: {} }) },
    } as never)

    // then
    expect(state.hasActiveBoulder).toBe(false)
  })

  test("prefers earliest JSON agent by time.created instead of filename order for first-message fallback helpers", async () => {
    // given
    const sessionID = "ses_json_first_agent"
    writeJsonMessage(sessionID, "msg_ffff0000_000001.json", "later-agent")
    writeFileSync(
      join(TEST_MESSAGE_STORAGE, sessionID, "msg_00000000_000999.json"),
      JSON.stringify({
        agent: "earliest-agent",
        model: { providerID: "openai", modelID: "gpt-5.4" },
        time: { created: 10 },
      }),
      "utf-8",
    )

    const { findFirstMessageWithAgent } = await import("../../features/hook-message-injector")

    // when
    const result = findFirstMessageWithAgent(join(TEST_MESSAGE_STORAGE, sessionID))

    // then
    expect(result).toBe("earliest-agent")
  })

  test("prefers newest JSON agent by time.created even when filenames look reversed and timestamps tie-break by filename only", async () => {
    // given
    const directory = createTempDir()
    const plansDir = join(directory, ".omo", "plans")
    mkdirSync(plansDir, { recursive: true })
    const planPath = join(plansDir, "json-random-id-plan.md")
    writeFileSync(planPath, "- [ ] unfinished task\n", "utf-8")
    mkdirSync(join(directory, ".omo"), { recursive: true })
    writeFileSync(
      join(directory, ".omo", "boulder.json"),
      JSON.stringify({
        active_plan: planPath,
        started_at: new Date().toISOString(),
        session_ids: ["ses_root_random", "ses_child_random"],
        session_origins: { ses_root_random: "direct", ses_child_random: "appended" },
        plan_name: "json-random-id-plan",
        agent: "atlas",
      }),
      "utf-8",
    )
    const sessionID = "ses_child_random"
    const messageDir = join(TEST_MESSAGE_STORAGE, sessionID)
    mkdirSync(messageDir, { recursive: true })
    testDirs.push(messageDir)
    const writeAtlas = (created: number) =>
      writeFileSync(
        join(messageDir, "msg_a91f00ab_000001.json"),
        JSON.stringify({
          agent: "atlas",
          model: { providerID: "openai", modelID: "gpt-5.4" },
          time: { created },
        }),
        "utf-8",
      )
    writeAtlas(100)
    writeFileSync(
      join(messageDir, "msg_f0e1d2c3_000002.json"),
      JSON.stringify({
        agent: "compaction",
        model: { providerID: "openai", modelID: "gpt-5.4" },
        time: { created: 200 },
      }),
      "utf-8",
    )
    writeFileSync(
      join(messageDir, "msg_d4c3b2a1_000003.json"),
      JSON.stringify({
        agent: "sisyphus-junior",
        model: { providerID: "openai", modelID: "gpt-5.4" },
        time: { created: 100 },
      }),
      "utf-8",
    )

    // when
    const client = {
      session: {
        messages: async () => ({ data: [] }),
        get: async ({ path }: { path: { id: string } }) => ({
          data: {
            id: path.id,
            parentID: path.id === sessionID ? "ses_root_random" : undefined,
          },
        }),
      },
    }
    const readState = () => getContinuationState(directory, sessionID, unsafeTestValue(client))
    const state = await readState()

    // then
    expect(state.hasActiveBoulder).toBe(false)
    writeAtlas(101)
    expect((await readState()).hasActiveBoulder).toBe(true)
  })
})
