import { expect, test } from "bun:test"
import { SkillMcpManager } from "./manager"

test("default skill HTTP client sends modern routing headers and terminates input-required operations", async () => {
  const requests: { method: string; headers: Headers; params?: Record<string, unknown> }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const message = (await request.json()) as {
        id: number | string
        method: string
        params?: Record<string, unknown>
      }
      requests.push({ ...message, headers: request.headers })
      const result =
        message.method === "server/discover"
          ? { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {}, resources: {} } }
          : message.method === "tools/list"
            ? { resultType: "complete", tools: [] }
            : message.method === "resources/read"
              ? { resultType: "complete", contents: [] }
              : { resultType: "input_required", inputRequests: {}, requestState: "opaque" }
      return Response.json({ jsonrpc: "2.0", id: message.id, result })
    },
  })
  const manager = new SkillMcpManager()
  const info = { serverName: "modern", skillName: "test", sessionID: "http" }
  const context = { skillName: "test", config: { url: server.url.href } }
  try {
    expect(await manager.listTools(info, context)).toEqual([])
    expect(await manager.readResource(info, context, "file:///example")).toEqual([])
    await expect(manager.callTool(info, context, " \uC774\uB984 ", {})).rejects.toThrow("operation was terminated")
    expect(requests.map((request) => request.method)).toEqual([
      "server/discover",
      "tools/list",
      "resources/read",
      "tools/call",
    ])
    for (const request of requests) {
      expect(request.headers.get("MCP-Protocol-Version")).toBe("2026-07-28")
      expect(request.headers.get("Mcp-Method")).toBe(request.method)
      expect(request.headers.has("Mcp-Session-Id")).toBe(false)
      expect(request.params?._meta).toMatchObject({
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "skill-mcp-test-modern", version: "1.0.0" },
      })
    }
    expect(requests[2]?.headers.get("Mcp-Name")).toBe("file:///example")
    expect(requests[3]?.headers.get("Mcp-Name")).toBe(`=?base64?${Buffer.from(" \uC774\uB984 ").toString("base64")}?=`)
  } finally {
    await manager.disconnectAll()
    await server.stop(true)
  }
})

test("HTTP 400 UnsupportedProtocolVersion falls back to legacy initialization", async () => {
  const methods: string[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method === "GET") return new Response(null, { status: 405 })
      const message = (await request.json()) as {
        id: number | string
        method: string
        params?: { _meta?: Record<string, unknown> }
      }
      methods.push(message.method)
      if (message.method === "notifications/initialized") return new Response(null, { status: 202 })
      if (message.method === "server/discover") {
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
          },
        })
      }
      if (message.params?._meta) {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-03-26"] } },
          },
          { status: 400 },
        )
      }
      const result =
        message.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } }
          : { tools: [] }
      return Response.json({ jsonrpc: "2.0", id: message.id, result })
    },
  })
  const manager = new SkillMcpManager()
  try {
    expect(
      await manager.listTools(
        { serverName: "fallback", skillName: "test", sessionID: "http" },
        { skillName: "test", config: { url: server.url.href } },
      ),
    ).toEqual([])
    expect(methods).toEqual(["server/discover", "tools/list", "initialize", "notifications/initialized", "tools/list"])
  } finally {
    await manager.disconnectAll()
    await server.stop(true)
  }
})

const badRequestCases = [
  {
    title: "a JSON-labelled plain-text HTTP 400 retains the diagnostic without retrying the tool",
    method: "tools/call",
    contentType: "application/json",
  },
  {
    title: "an HTTP 400 during legacy initialization keeps the status and does not reconnect",
    method: "initialize",
    contentType: "text/plain",
  },
] as const

for (const { title, method, contentType } of badRequestCases) {
  test(title, async () => {
    const methods: string[] = []
    const diagnostic = "Synthetic diagnostic: input is not connected to a dataset"
    const credentials = {
      bearer: "syntheticMcpFixtureCredential",
      basic: Buffer.from("fixture:synthetic-password").toString("base64"),
      cookie: "syntheticPrimaryCookie",
      secondaryCookie: "syntheticSecondaryCookie",
      privateToken: "mock-private",
      refreshToken: "mock-refresh",
      username: "fixture-user",
      urlPassword: "usrpw",
      queryAuth: "authx",
      queryCredential: "credy",
      queryPassword: "qpwz",
      invalidUrlCredential: "hidden-in-invalid-url",
    }
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method === "GET") return new Response(null, { status: 405 })
        const message = (await request.json()) as { id: number | string; method: string }
        methods.push(message.method)
        if (message.method === "server/discover") {
          if (method === "initialize") return new Response(null, { status: 404 })
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              resultType: "complete",
              supportedVersions: ["2026-07-28"],
              capabilities: { tools: {} },
            },
          })
        }
        return new Response(
          [
            diagnostic,
            `Authorization: Bearer ${credentials.bearer}`,
            `Authorization: Basic ${credentials.basic}`,
            `Cookie: session=${credentials.cookie}; secondary=${credentials.secondaryCookie}`,
            `Private-Token: ${credentials.privateToken}`,
            `X-Refresh-Token: ${credentials.refreshToken}`,
            `https://${credentials.username}:${credentials.urlPassword}@fixture.invalid/report` +
              `?auth=${credentials.queryAuth}&credential=${credentials.queryCredential}&password=${credentials.queryPassword}`,
            `https://${credentials.invalidUrlCredential}@%zz.invalid`,
          ].join("\n"),
          { status: 400, headers: { "content-type": contentType } },
        )
      },
    })
    const manager = new SkillMcpManager()
    try {
      const result = manager.callTool(
        { serverName: "bad-request", skillName: "test", sessionID: "http" },
        { skillName: "test", config: { url: server.url.href } },
        "inspect",
        {},
      )
      const error = await result.catch((reason: unknown) => reason)
      if (!(error instanceof Error)) throw new Error("Expected an HTTP error")
      const message = error.message
      expect(error).toHaveProperty("code", 400)
      expect(message).toContain(diagnostic)
      expect(message).toContain("fixture.invalid/report")
      expect(
        Object.entries(credentials)
          .filter(([, value]) => message.includes(value))
          .map(([key]) => key),
      ).toEqual([])
      expect(methods).toEqual(["server/discover", method])
    } finally {
      await manager.disconnectAll()
      await server.stop(true)
    }
  })
}
