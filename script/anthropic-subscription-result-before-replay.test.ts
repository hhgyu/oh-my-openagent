import { describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

// The registry is private and the bundle drops its test overrides. Expose the original
// bindings in a disposable module, leaving the installed package and its singleton alone.
async function loadSessionPump() {
  const chunks = new URL("./chunks/", import.meta.resolve("@code-yeongyu/senpi"))
  for (const name of readdirSync(chunks)) {
    if (!name.startsWith("chunk-") || !name.endsWith(".js")) continue
    const source = readFileSync(new URL(name, chunks), "utf8")
    if (!source.includes("AnthropicSubscriptionSessionRegistry")) continue
    const root = mkdtempSync(join(tmpdir(), "senpi-session-pump-"))
    try {
      const file = join(root, "pump.mjs")
      const linked = source.replace(
        /(from\s*|import\(\s*)["'](\.\/[^"']+\.js)["']/g,
        (_, prefix: string, path: string) => prefix + JSON.stringify(new URL(path, chunks).href),
      )
      writeFileSync(
        file,
        `${linked}
export { AnthropicSubscriptionSessionRegistry, activeSessionRegistryBoundary, submitSessionTurn, sanitizeTerminalFailure };
`,
      )
      return await import(pathToFileURL(file).href)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  throw new Error("Installed Senpi bundle has no Anthropic subscription registry chunk")
}

// This imports the installed Senpi runtime so the pinned release keeps surfacing a pre-replay SDK
// result as the failure it reports (senpi 2026.9.3-2 ships this natively; omo used to patch it in).
describe("anthropic-subscription result-before-replay", () => {
  test("surfaces the SDK result cause and classifies it as a query failure", async () => {
    const {
      AnthropicSubscriptionSessionRegistry,
      activeSessionRegistryBoundary,
      submitSessionTurn,
      sanitizeTerminalFailure,
    } = await loadSessionPump()
    const { promise, resolve: emit } = Promise.withResolvers<unknown>()
    const query = {
      async *[Symbol.asyncIterator]() {
        yield await promise
      },
      async interrupt() {},
      close() {},
    }
    const { queryFactory } = activeSessionRegistryBoundary
    activeSessionRegistryBoundary.queryFactory = () => query
    try {
      const registry = new AnthropicSubscriptionSessionRegistry()
      const entry = registry.getOrCreate({
        senpiSessionId: "result-before-replay",
        accountName: "default",
        modelId: "claude-test",
        toolsetHash: "tools",
        systemPromptHash: "prompt",
        options: {},
      })
      const turn = submitSessionTurn(registry, entry, { message: { role: "user", content: "hello" } })
      await entry.inputController[Symbol.asyncIterator]().next()
      emit({
        type: "result",
        subtype: "error_during_execution",
        errors: ["All Claude accounts are exhausted"],
        result: "All Claude accounts are exhausted",
        uuid: "result",
        session_id: entry.sdkSessionId,
      })

      const error = await turn.then(
        () => undefined,
        (value: Error) => value,
      )
      expect(error).toBeInstanceOf(Error)
      expect(error?.message).toContain("All Claude accounts are exhausted")
      expect(sanitizeTerminalFailure(error)).toBe("query_failed")
      expect(entry.activeTurn).toBeNull()
    } finally {
      activeSessionRegistryBoundary.queryFactory = queryFactory
    }
  })
})
