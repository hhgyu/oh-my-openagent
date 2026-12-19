import { describe, expect, it } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { testOpenCodeStorage } from "../../../../../test-env"
import { getOrCreateMessageDir } from "./message-directory"

const TEST_MESSAGE_STORAGE = join(testOpenCodeStorage, "message")

describe("message directory boundaries", () => {
  it("accepts nested storage directories whose names start with two dots", () => {
    // given
    const sessionID = `ses_dotdot_prefix_${randomUUID()}`
    mkdirSync(TEST_MESSAGE_STORAGE, { recursive: true })
    const projectDir = mkdtempSync(join(TEST_MESSAGE_STORAGE, "..project-"))
    try {
      const nestedPath = join(projectDir, sessionID)
      mkdirSync(nestedPath)

      // when
      const result = getOrCreateMessageDir(sessionID)

      // then
      expect(result).toBe(nestedPath)
    } finally {
      rmSync(join(TEST_MESSAGE_STORAGE, sessionID), { recursive: true, force: true })
      rmSync(projectDir, { recursive: true, force: true })
    }
  })
})
