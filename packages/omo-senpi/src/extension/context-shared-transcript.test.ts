/// <reference types="bun-types" />

// senpi deep-copies the whole transcript before every model request unless every `context` and
// `context_with_system` handler declared `{ mutatesMessages: false }` (senpi#2525).

import { describe, expect, it } from "bun:test"

import { FakeExtensionAPI } from "../../test-support/fake-extension-api"
import { registerIsolatedUltrawork } from "../components/ultrawork/ultrawork.test-support"
import { SENPI_ULTRAWORK_DIRECTIVE } from "../components/ultrawork/generated-directive"
import extension from "./index"

interface LoadedExtension {
  readonly handlers: Map<string, unknown[]>
  readonly nonMutatingContextHandlers?: WeakSet<object>
}

interface SenpiLoader {
  loadExtensionFromFactory(
    factory: (pi: unknown) => Promise<void>,
    cwd: string,
    eventBus: unknown,
    runtime: unknown,
    extensionPath: string,
  ): Promise<LoadedExtension>
  createExtensionRuntime(): unknown
  createEventBus(): unknown
}

const loader = {
  ...(await import("@code-yeongyu/senpi/extension-host")),
  ...(await import("@code-yeongyu/senpi")),
} as unknown as SenpiLoader

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const nested of Object.values(value)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}

describe("omo-senpi context hooks and the live transcript", () => {
  it("#given the real extension #when the host loads it #then every context hook declares it mutates no message", async () => {
    // when
    const loaded = await loader.loadExtensionFromFactory(
      extension,
      process.cwd(),
      loader.createEventBus(),
      loader.createExtensionRuntime(),
      "<omo-senpi>",
    )

    // then
    const handlers = ["context", "context_with_system"].flatMap((event) => loaded.handlers.get(event) ?? [])
    expect(handlers.length).toBeGreaterThan(0)
    const undeclared = handlers.filter((handler) => !loaded.nonMutatingContextHandlers?.has(handler as object))
    expect(undeclared).toEqual([])
  })

  it("#given a frozen transcript #when the ultrawork hook selects another model's directive #then it answers with new messages", async () => {
    // given
    const pi = new FakeExtensionAPI()
    await registerIsolatedUltrawork(pi)
    const messages = deepFreeze([
      { role: "user", content: SENPI_ULTRAWORK_DIRECTIVE },
      { role: "user", content: [{ type: "text", text: SENPI_ULTRAWORK_DIRECTIVE }] },
    ])

    // when
    const [result] = await pi.dispatch("context", deepFreeze({ messages }), { model: { id: "gpt-6-astra" } })

    // then
    const selected = (result as { messages: unknown[] }).messages
    expect(selected).toHaveLength(2)
    expect(selected).not.toEqual(messages)
  })
})
