import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { createMemoryIdentityContext, type MemoryIdentityContext } from "./context"
import { registerMemoryGuard } from "./guard"
import { componentContext, sessionContext } from "./memory.test-support"
import { MEMORY_TOOL_NAME, createMemoryTools, registerMemoryTools } from "./tools"
import { boundFixture, seedFile, textOf } from "./tools.test-support"
import { sessionIdFrom } from "./wiring-context"

test("#given two bound sessions #when one edits after the other has read #then only rereading permits a nonduplicate insert", async () => {
  const fixture = await boundFixture()
  const file_path = "system/cas.md"
  await seedFile(fixture, file_path, "first\nlast")
  const writer = createMemoryIdentityContext(fixture.context)
  const resolve = (id?: string) => (id === "reader" ? fixture.context : id === "writer" ? writer : undefined)
  const pi = new FakeExtensionAPI()
  registerMemoryGuard(pi, componentContext(), { getContext: (eventContext) => resolve(sessionIdFrom(eventContext)) })
  const reader = sessionContext({ sessionId: "reader" })
  const path = join(fixture.repo.dir, file_path)
  const read = async () => {
    const call = { toolCallId: "read", toolName: "read", input: { path, limit: 1 } }
    await pi.dispatch("tool_call", call, reader)
    const text = (await readFile(path, "utf8")).split("\n")[0] ?? ""
    await pi.dispatch("tool_execution_end", { ...call, isError: false }, reader)
    await pi.dispatch("tool_result", { ...call, isError: false, content: [{ type: "text", text }] }, reader)
  }
  const notified: MemoryIdentityContext[] = []
  const [tool] = createMemoryTools(resolve, { onCommit: (_commit, context) => notified.push(context) })
  const insert = (insert_text: string, sessionId: string) =>
    tool.execute(
      "write",
      { command: "insert", reason: "insert", file_path, insert_line: 2, insert_text },
      undefined,
      undefined,
      sessionContext({ sessionId }),
    )

  await read()
  expect((await insert("winner", "writer")).isError).toBeUndefined()
  const head = await fixture.repo.head()
  expect((await insert("loser", "reader")).details.errorCode).toBe("stale_read")
  expect((await insert("winner", "reader")).isError).toBeUndefined()
  expect(await fixture.repo.head()).toBe(head)
  expect(notified).toEqual([writer])
  expect(await fixture.repo.status()).toBe("")
  expect(await readFile(path, "utf8")).toEndWith("first\nwinner\nlast")

  await read()
  expect((await insert("after reread", "reader")).isError).toBeUndefined()
  expect(notified).toEqual([writer, fixture.context])
  expect(await readFile(path, "utf8")).toEndWith("first\nafter reread\nwinner\nlast")
  const ownHead = await fixture.repo.head()
  const staleAfterOwnWrite = await insert("without reread", "reader")
  expect(staleAfterOwnWrite.details.errorCode).toBe("stale_read")
  expect(textOf(staleAfterOwnWrite)).toContain("even if your own edit changed it")
  expect(await fixture.repo.head()).toBe(ownHead)
})

describe("memory tool registration", () => {
  test("#given a context resolver #when registerMemoryTools runs #then both tools are captured with sequential execution and prompt metadata", () => {
    // given
    const pi = new FakeExtensionAPI()

    // when
    registerMemoryTools(pi, () => undefined)

    // then
    const names = pi.tools.map((tool) => tool["name"])
    expect(names).toEqual([MEMORY_TOOL_NAME])
    for (const tool of pi.tools) {
      expect(tool["executionMode"]).toBe("sequential")
      expect(typeof tool["label"]).toBe("string")
      expect(typeof tool["description"]).toBe("string")
      expect(typeof tool["promptSnippet"]).toBe("string")
      const guidelines = tool["promptGuidelines"]
      expect(Array.isArray(guidelines)).toBe(true)
      expect((guidelines as readonly unknown[]).length).toBeGreaterThan(0)
      expect(typeof tool["parameters"]).toBe("object")
      expect(typeof tool["execute"]).toBe("function")
    }
  })

  test("#given memory tools that carry renderResult #when created #then each definition has renderShell self", () => {
    // given / when
    const tools = createMemoryTools(() => undefined)

    // then
    expect(tools.length).toBeGreaterThan(0)
    for (const tool of tools) {
      expect(typeof tool.renderResult).toBe("function")
      expect(tool.renderShell).toBe("self")
    }
  })

  test("#given the memory tool description #when inspected #then it documents omo identity, frontmatter rules, and result strings", () => {
    // given
    const pi = new FakeExtensionAPI()
    registerMemoryTools(pi, () => undefined)

    // when
    const description = String(pi.tools[0]?.["description"] ?? "")

    // then
    expect(description).toContain("memory repo")
    expect(description).toContain("frontmatter")
    expect(description).toContain("read_only")
    expect(description).toContain("harness will sync after the turn")
  })
})

describe("memory tool activation", () => {
  test("#given no bound identity #when the memory tool executes #then an actionable initialization error is returned", async () => {
    // given
    const [memoryTool] = createMemoryTools(() => undefined)

    // when
    const memoryResult = await memoryTool.execute("call-1", {
      command: "create",
      reason: "x",
      file_path: "a.md",
      description: "d",
    })

    // then
    expect(memoryResult.isError).toBe(true)
    expect(textOf(memoryResult)).toContain("no memory identity bound")
    expect(textOf(memoryResult)).toContain("next user turn")
    expect(textOf(memoryResult)).not.toContain("enable omo memory")
  })

  test("#given a resolver that binds after registration #when the tool executes #then activation follows binding", async () => {
    // given
    const fixture = await boundFixture()
    const holder: { current: MemoryIdentityContext | undefined } = { current: undefined }
    const [memoryTool] = createMemoryTools(() => holder.current)

    // when
    const stale = await memoryTool.execute("call-1", {
      command: "create",
      reason: "early",
      file_path: "a.md",
      description: "d",
    })
    holder.current = fixture.context
    const bound = await memoryTool.execute("call-2", {
      command: "create",
      reason: "Track a",
      file_path: "a.md",
      description: "d",
    })

    // then
    expect(stale.isError).toBe(true)
    expect(bound.isError).toBeUndefined()
  })
})
