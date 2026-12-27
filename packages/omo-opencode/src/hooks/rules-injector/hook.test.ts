/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { createRulesInjectorHook } from "./hook"

const RULE_TEXT = "RULE-SENTINEL-TYPESCRIPT"

describe("rules injector after apply_patch", () => {
  let project = ""
  let sessionID = ""

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), "rules-apply-patch-"))
    sessionID = `ses_${randomUUID()}`
    mkdirSync(join(project, ".git"))
    mkdirSync(join(project, ".omo", "rules"), { recursive: true })
    mkdirSync(join(project, "src"))
    writeFileSync(join(project, ".omo", "rules", "typescript.md"), `---\nglobs: "src/**/*.ts"\n---\n${RULE_TEXT}\n`)
  })

  afterEach(() => {
    rmSync(project, { recursive: true, force: true })
  })

  async function runApplyPatch(metadata: unknown, patchText: string): Promise<string> {
    const client = { session: { messages: async () => ({ data: [] }) } }
    const hook = createRulesInjectorHook({ directory: project, client: client as never } as PluginInput)
    const output = { title: "Success. Updated the following files:", output: "done", metadata }

    await hook["tool.execute.after"]({ tool: "apply_patch", sessionID, callID: "call-1", args: { patchText } }, output)
    await hook.event({ event: { type: "session.deleted", properties: { info: { id: sessionID } } } })

    return output.output
  }

  it("#given result metadata naming a moved file #when the patch finishes #then rules of the target apply", async () => {
    const files = [{ filePath: join(project, "notes.md"), movePath: join(project, "src", "moved.ts"), type: "move" }]

    const output = await runApplyPatch({ files }, "")

    expect(output).toContain(RULE_TEXT)
  })

  it("#given no file metadata #when the patch finishes #then rules of the patch header paths apply", async () => {
    const patchText = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n*** End Patch"

    const output = await runApplyPatch({}, patchText)

    expect(output).toContain(RULE_TEXT)
  })

  it("#given a patch that only deletes #when it finishes #then no rule is injected", async () => {
    const files = [{ filePath: join(project, "src", "gone.ts"), type: "delete" }]

    const output = await runApplyPatch({ files }, "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch")

    expect(output).toBe("done")
  })

  it.each([
    { name: "add without a space", headers: ["*** Add File:src/a.ts"], injections: 1 },
    { name: "add with two spaces", headers: ["*** Add File:  src/a.ts"], injections: 1 },
    { name: "update without a space", headers: ["*** Update File:src/a.ts"], injections: 1 },
    { name: "move onto a matching file", headers: ["*** Update File:notes.md", "*** Move to:src/b.ts"], injections: 1 },
    {
      name: "move away from a matching file",
      headers: ["*** Update File:src/a.ts", "*** Move to:  a.md"],
      injections: 0,
    },
    { name: "delete", headers: ["*** Delete File:src/a.ts"], injections: 0 },
    { name: "the same file twice", headers: ["*** Update File:src/a.ts", "*** Update File:  src/a.ts"], injections: 1 },
    { name: "a file outside the project", headers: ["*** Add File:../outside.ts"], injections: 0 },
    { name: "CRLF line endings", headers: ["*** Add File: src/a.ts"], newline: "\r\n", injections: 1 },
  ])(
    "#given only patch headers for $name #then the rule is injected $injections times",
    async ({ headers, injections, newline = "\n" }) => {
      const patchText = ["*** Begin Patch", ...headers, "*** End Patch"].join(newline)

      const output = await runApplyPatch({}, patchText)

      expect(output.split(RULE_TEXT)).toHaveLength(injections + 1)
    },
  )
})
