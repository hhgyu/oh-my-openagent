import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { isUnpromptedTranscript } from "./session-path"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function transcript(...entries: readonly object[]): string {
  const root = mkdtempSync(join(tmpdir(), "session-path-"))
  roots.push(root)
  const path = join(root, "session.jsonl")
  writeFileSync(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""))
  return path
}

describe("isUnpromptedTranscript", () => {
  const header = { type: "session", version: 3, id: "s" }

  test("#given the header a daemon writes on closing an unprompted session #when checked #then it is unprompted", () => {
    expect(isUnpromptedTranscript(transcript(header, { type: "model_change", modelId: "m" }))).toBe(true)
  })

  test("#given a transcript whose prompt reached disk #when checked #then it is not unprompted", () => {
    const prompt = { type: "message", id: "1", message: { role: "user", content: "work" } }

    expect(isUnpromptedTranscript(transcript(header, prompt))).toBe(false)
  })
})
