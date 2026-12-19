import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { testOpenCodeStorage } from "../../../../../test-env"
import * as storageDetection from "../../shared/opencode-storage-detection"
import { cleanupTruncationBackups, recoverTruncatedOutput, truncateToolResult } from "./tool-result-storage"

const sessionID = `ses_${randomUUID()}`
const messageID = `msg_${randomUUID()}`
const messageDir = join(testOpenCodeStorage, "message", sessionID)
const partDir = join(testOpenCodeStorage, "part", messageID)
const partPath = join(partDir, "part1.json")

describe("tool-result-storage non-destructive truncation", () => {
  beforeEach(() => {
    spyOn(storageDetection, "isSqliteBackend").mockReturnValue(false)
    mkdirSync(messageDir, { recursive: true })
    writeFileSync(join(messageDir, `${messageID}.json`), JSON.stringify({ id: messageID, sessionID }))
    mkdirSync(partDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(messageDir, { recursive: true, force: true })
    rmSync(partDir, { recursive: true, force: true })
  })

  function writePartFile(path: string, output: string): void {
    const part = {
      id: "part1",
      sessionID,
      messageID,
      type: "tool" as const,
      callID: "call1",
      tool: "test-tool",
      state: {
        status: "completed" as const,
        input: {},
        output,
      },
    }
    writeFileSync(path, JSON.stringify(part, null, 2))
  }

  it("writes an .original backup when truncating", () => {
    const originalOutput = "original output content"

    writePartFile(partPath, originalOutput)
    const result = truncateToolResult(partPath)

    expect(result.success).toBe(true)
    expect(existsSync(`${partPath}.original`)).toBe(true)
    expect(readFileSync(`${partPath}.original`, "utf-8")).toBe(originalOutput)
  })

  it("recovers the original output from the .original backup", () => {
    const originalOutput = "recoverable original output"

    writePartFile(partPath, originalOutput)
    truncateToolResult(partPath)

    const recovered = recoverTruncatedOutput(partPath)
    expect(recovered).toBe(originalOutput)
  })

  it("cleans up .original backups and returns the deleted count", () => {
    const originalOutput = "output to be cleaned up"

    writePartFile(partPath, originalOutput)
    truncateToolResult(partPath)

    expect(existsSync(`${partPath}.original`)).toBe(true)

    const deletedCount = cleanupTruncationBackups(sessionID)

    expect(deletedCount).toBe(1)
    expect(existsSync(`${partPath}.original`)).toBe(false)
  })
})
