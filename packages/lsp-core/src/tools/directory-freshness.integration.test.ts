import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it, spyOn } from "bun:test"

import { ControlledClock } from "../lsp/controlled-clock-test-support.js"
import { getLspManager } from "../lsp/manager.js"
import { contextFor, installTypescript } from "../lsp/typescript-project-test-support.js"
import {
  createWorkspaceEditTestHarness,
  diagnostic,
  waitForEventCount,
} from "../lsp/workspace-apply-edit-test-support.js"
import { runWithRequestContext } from "../request-context.js"
import { executeLspDiagnostics } from "./diagnostics.js"

const harness = createWorkspaceEditTestHarness()
afterEach(harness.cleanup)

it("reports a future-only timeout per file and never reuses the premature publish after editing", async () => {
  const clock = new ControlledClock()
  const { client, workspace, events } = await harness.makeClient(
    { publishDiagnostics: [{ trigger: "didOpen", version: 2, diagnostics: [], awaitClientDelivery: true }] },
    { timerProvider: clock, diagnosticsFreshnessTimeoutMs: 300 },
  )
  const directory = join(workspace, "src")
  const file = join(directory, "edited.ts")
  mkdirSync(directory)
  writeFileSync(file, "const before = 1\n")
  writeFileSync(join(workspace, "package.json"), "{}")
  installTypescript(join(workspace, "node_modules"), 7)
  await client.openFile(file)
  expect(
    await waitForEventCount(events, (e) => e.type === "clientResponse" && e.method === "workspace/configuration", 1),
  ).toHaveLength(1)
  const acquire = spyOn(getLspManager(), "getClient").mockResolvedValue(client)
  try {
    const scan = runWithRequestContext(contextFor(workspace), () =>
      executeLspDiagnostics({ filePath: directory, severity: "all" }),
    )
    await Promise.race([clock.waitForTimer(300), scan])
    clock.advanceBy(300)
    const result = await scan
    writeFileSync(file, "const after: number = 'bad'\n")
    await client.openFile(file)
    const next = client.diagnostics(file)
    await Promise.race([clock.waitForTimer(300), next])
    clock.advanceBy(300)
    expect(result.details).toMatchObject({
      fileFailures: [{ file, error: expect.stringContaining("Timed out") }],
    })
    expect((await next).transientError?.kind).toBe("freshness_timeout")
    expect(result.content[0]?.text).toContain("Timed out")
  } finally {
    acquire.mockRestore()
  }
})

for (const previous of [[], [diagnostic("earlier problem")]]) {
  it(`marks a directory result unconfirmed after an edit with ${previous.length} previously published diagnostics`, async () => {
    const clock = new ControlledClock()
    const { client, workspace } = await harness.makeClient(
      { publishDiagnostics: [{ trigger: "didOpen", version: 1, diagnostics: previous }] },
      { timerProvider: clock, diagnosticsFreshnessTimeoutMs: 300 },
    )
    const directory = join(workspace, "src")
    const file = join(directory, "edited.ts")
    mkdirSync(directory)
    writeFileSync(file, "const before = 1\n")
    expect(await client.diagnostics(file)).toEqual({ items: previous })

    // Route the real directory tool back to the same warm client and its controlled clock.
    writeFileSync(join(workspace, "package.json"), "{}")
    installTypescript(join(workspace, "node_modules"), 7)
    const acquire = spyOn(getLspManager(), "getClient").mockResolvedValue(client)
    try {
      writeFileSync(file, "const after = 2\n")
      const pending = runWithRequestContext(contextFor(workspace), () =>
        executeLspDiagnostics({ filePath: directory, severity: "all" }),
      )
      await Promise.race([clock.waitForTimer(300), pending])
      clock.advanceBy(300)
      const result = await pending
      const output = result.content[0]?.text
      expect(output).toContain(`Total diagnostics: ${previous.length}`)
      expect(output).toContain(file)
      expect(output).toContain("may not reflect")
      if (previous.length) expect(output).toContain("earlier problem")
      expect(result.details).toMatchObject({
        mode: "directory",
        fileFailures: [],
        unconfirmedFiles: [{ file, kind: "not_republished", message: expect.stringContaining("may not reflect") }],
      })
    } finally {
      acquire.mockRestore()
    }
  })
}
