import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { testOpenCodeStorage } from "../../../../../test-env"

import { clearBoulderState, writeBoulderState } from "../../features/boulder-state"
import { _resetForTesting, registerAgentName } from "../../features/claude-code-session-state"
import type { BoulderState } from "../../features/boulder-state"

import { resetSqliteBackendCache } from "../../shared/opencode-storage-detection"
import { resetVersionCache, setVersionCache } from "../../shared/opencode-version"
import { createAtlasHook } from "./index"

describe("atlas hook compaction agent filtering", () => {
  let testDirectory: string
  const parentID = "ses_atlas_parent"
  const sessionID = `ses_${randomUUID()}`
  const messageDir = join(testOpenCodeStorage, "message", sessionID)

  function createMockPluginInput() {
    const promptMock = mock(() => Promise.resolve())
    return {
      directory: testDirectory,
      client: {
        session: {
          get: async () => ({ data: { parentID } }),
          messages: async () => ({ data: [] }),
          prompt: promptMock,
          promptAsync: promptMock,
        },
      },
      _promptMock: promptMock,
    } as Parameters<typeof createAtlasHook>[0] & { _promptMock: ReturnType<typeof mock> }
  }

  beforeEach(() => {
    setVersionCache("1.0.0")
    resetSqliteBackendCache()
    testDirectory = join(tmpdir(), `atlas-compaction-test-${randomUUID()}`)
    mkdirSync(testDirectory, { recursive: true })
    clearBoulderState(testDirectory)
    _resetForTesting()
    registerAgentName("atlas")
    registerAgentName("sisyphus")
  })

  afterEach(() => {
    resetVersionCache()
    resetSqliteBackendCache()
    rmSync(messageDir, { recursive: true, force: true })
    clearBoulderState(testDirectory)
    rmSync(testDirectory, { recursive: true, force: true })
    _resetForTesting()
  })

  test("should inject continuation when the latest message is compaction but the previous agent matches atlas", async () => {
    // given
    const planPath = join(testDirectory, "test-plan.md")
    writeFileSync(planPath, "# Plan\n- [ ] Task 1\n- [ ] Task 2")

    const state: BoulderState = {
      active_plan: planPath,
      started_at: "2026-01-02T10:00:00Z",
      session_ids: [parentID, sessionID],
      session_origins: { [parentID]: "direct", [sessionID]: "appended" },
      plan_name: "test-plan",
      agent: "atlas",
    }
    writeBoulderState(testDirectory, state)
    mkdirSync(messageDir, { recursive: true })
    const model = { providerID: "anthropic", modelID: "claude-opus-4-7" }
    writeFileSync(join(messageDir, "msg_001.json"), JSON.stringify({ agent: "atlas", model }))
    writeFileSync(join(messageDir, "msg_002.json"), JSON.stringify({ agent: "compaction", model }))

    const mockInput = createMockPluginInput()
    const hook = createAtlasHook(mockInput)

    // when
    await hook.handler({
      event: {
        type: "session.idle",
        properties: { sessionID },
      },
    })

    // then
    expect(mockInput._promptMock).toHaveBeenCalledTimes(1)
  })
})
