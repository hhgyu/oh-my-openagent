import { afterEach, expect, test } from "bun:test"

import { awaitWithinTestBudget } from "../../../../../../test-support/test-deadline"
import {
  b64urlOfHex,
  createHttpTransport,
  hexOfB64url,
  SyncAuthError,
  SyncHttpError,
  SyncNetworkError,
} from "./http-transport"
import { SYNC_CAPABILITIES, SYNC_CONTRACT_VERSION, syncRequestHeaders } from "../../contract-version"
import { startWireServer, type WireServer } from "./wire-server.test-support"

const servers: WireServer[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop()
})

async function pair() {
  const server = startWireServer({ token: "tok", devices: { a: "dev-a", b: "dev-b" } })
  servers.push(server)
  const a = createHttpTransport({ baseUrl: server.url, token: () => server.tokenOf("a") })
  const b = createHttpTransport({ baseUrl: server.url, token: () => server.tokenOf("b") })
  return { server, a, b }
}

const pushedIds: string[] = []
const sha256Hex = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
const batchId = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url")

async function pushOne(t: ReturnType<typeof createHttpTransport>, bytes: Uint8Array, baseSeq: number) {
  const digest = sha256Hex(bytes)
  const uploadId = await t.reserve(bytes.byteLength, digest)
  await t.upload(uploadId, bytes)
  const id = batchId()
  const result = await t.append({
    uploadId,
    digest,
    baseSeq,
    batchId: id,
    epoch: 1,
    link: "A".repeat(43),
    recordSig: "S".repeat(86),
  })
  pushedIds.push(id)
  return result
}

test("digests travel as 43-character base64url and come back as the same hex", () => {
  const hex = sha256Hex(new TextEncoder().encode("x"))
  expect(b64urlOfHex(hex)).toHaveLength(43)
  expect(hexOfB64url(b64urlOfHex(hex))).toBe(hex)
})

test("reserve, upload and append land a batch the other device pulls and downloads byte for byte", async () => {
  const { a, b } = await pair()
  const bytes = new TextEncoder().encode("sealed batch")
  expect(await pushOne(a, bytes, 0)).toEqual({ ok: true, seq: 1 })
  const page = await b.pull(0, 500)
  expect(page.more).toBe(false)
  expect(page.snapshot).toBeNull()
  expect(page.entries).toHaveLength(1)
  const [entry] = page.entries
  if (entry === undefined) throw new Error("no entry")
  expect(entry).toMatchObject({
    seq: 1,
    kind: "batch",
    digest: sha256Hex(bytes),
    author: "device:dev-a",
    batchId: pushedIds.at(-1),
  })
  expect(entry.batchId).toMatch(/^[A-Za-z0-9_-]{22}$/)
  expect(await b.download(entry.objectId)).toEqual(bytes)
})

test("a token that cannot be refreshed fails the request as SyncAuthError, and a token the server refuses as a 401 (omo #10637)", async () => {
  const { server } = await pair()
  const refused = new Error("refresh refused")
  const unrefreshable = createHttpTransport({ baseUrl: server.url, token: () => Promise.reject(refused) })
  const failure = await unrefreshable.pull(0, 500).then(
    () => null,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(SyncAuthError)
  expect((failure as SyncAuthError).cause).toBe(refused)
  const unknownDevice = createHttpTransport({ baseUrl: server.url, token: () => "not-a-device-token" })
  const refusal = await unknownDevice.pull(0, 500).then(
    () => null,
    (error: unknown) => error,
  )
  expect(refusal).toBeInstanceOf(SyncHttpError)
  expect(refusal).toMatchObject({ code: "unauthorized", status: 401, transient: false })
})

test("a sync service that cannot be reached fails the request as SyncNetworkError, keeping the fetch error (omo #10637)", async () => {
  const refused = new TypeError("fetch failed")
  const unreachable = createHttpTransport({
    baseUrl: "http://sync.invalid",
    token: () => "tok",
    fetch: (() => Promise.reject(refused)) as unknown as typeof fetch,
  })
  const failure = await unreachable.pull(0, 500).then(
    () => null,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(SyncNetworkError)
  expect((failure as SyncNetworkError).cause).toBe(refused)
})

test("a stale base answers stale_base with the server's head", async () => {
  const { a, b } = await pair()
  await pushOne(a, new TextEncoder().encode("one"), 0)
  expect(await pushOne(b, new TextEncoder().encode("two"), 0)).toEqual({ ok: false, error: "stale_base", head: 1 })
})

test("a full page asks for more, and the snapshot comes from the state route", async () => {
  const { server, a, b } = await pair()
  server.pageSize = 2
  for (const n of [0, 1, 2]) await pushOne(a, new TextEncoder().encode(`b${n}`), n)
  const first = await b.pull(0, 500)
  expect([first.entries.map((e) => e.seq), first.more]).toEqual([[1, 2], true])
  const rest = await b.pull(2, 500)
  expect([rest.entries.map((e) => e.seq), rest.more]).toEqual([[3], false])
  server.compactTo(2, ["c1", "c2"])
  const after = await b.pull(0, 500)
  expect(after.snapshot).toEqual({ coversSeq: 2, objectIds: ["c1", "c2"], digest: null })
  expect(after.entries.map((e) => e.seq)).toEqual([3])
})

test("sync off, quota and an update requirement map to their own refusals; a 5xx is a thrown transient error", async () => {
  const { server, a } = await pair()
  server.refuseNext = "entitlement_required"
  await expect(a.reserve(3, sha256Hex(new Uint8Array(3)))).rejects.toMatchObject({ code: "entitlement_required" })
  server.failNext = 503
  await expect(a.pull(0, 500)).rejects.toMatchObject({ code: "unavailable", transient: true })
})

test("#given a batch appended after a pull #when a fresh stream opens #then it announces the missed head without another append", async () => {
  const { a, b } = await pair()
  expect((await b.pull(0, 500)).head).toBe(0)
  expect(await pushOne(a, new TextEncoder().encode("between"), 0)).toEqual({ ok: true, seq: 1 })

  const announced = Promise.withResolvers<number>()
  const stop = b.subscribe({
    onAdvanced: announced.resolve,
    onConnected: () => undefined,
    onStateChanged: () => undefined,
  })
  try {
    expect(await awaitWithinTestBudget(announced.promise, "the head appended before the stream opened")).toBe(1)
  } finally {
    stop()
  }
})

test("#given a first state read that fails when the stream opens #when it is read again #then the missed head is announced without another append", async () => {
  const { server, a } = await pair()
  expect(await pushOne(a, new TextEncoder().encode("between"), 0)).toEqual({ ok: true, seq: 1 })
  let failures = 1
  const failingOnce: typeof fetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).endsWith("/v1/sync/state") && failures > 0) {
        failures -= 1
        return new Response("{}", { status: 503 })
      }
      return fetch(...args)
    },
    { preconnect: fetch.preconnect },
  )
  const b = createHttpTransport({
    baseUrl: server.url,
    token: () => server.tokenOf("b"),
    fetch: failingOnce,
    streamRetryMs: 1,
  })

  const announced = Promise.withResolvers<number>()
  const stop = b.subscribe({
    onAdvanced: announced.resolve,
    onConnected: () => undefined,
    onStateChanged: () => undefined,
  })
  try {
    expect(await awaitWithinTestBudget(announced.promise, "the head read after a failed state read")).toBe(1)
    expect(failures).toBe(0)
  } finally {
    stop()
  }
})

test("#given a state read that outlives its connection #when the next connection has reported its head #then the late answer is dropped", async () => {
  const late = Promise.withResolvers<Response>()
  const answered = Promise.withResolvers<void>()
  let reads = 0
  const state = (seq: number) => Response.json({ head: { seq }, oldest_retained_seq: 1, snapshot: null })
  const twoConnections: typeof fetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      if (!String(args[0]).endsWith("/v1/sync/state")) {
        return new Response(
          new ReadableStream({ start: (controller) => (reads === 0 ? controller.close() : undefined) }),
        )
      }
      reads += 1
      return reads === 1 ? late.promise : state(3)
    },
    { preconnect: fetch.preconnect },
  )
  const transport = createHttpTransport({
    baseUrl: "http://sync.invalid",
    token: () => "tok",
    fetch: twoConnections,
    streamRetryMs: 1,
  })
  const heads: number[] = []
  const stop = transport.subscribe({
    onAdvanced: (head) => {
      heads.push(head)
      answered.resolve()
    },
    onConnected: () => undefined,
    onStateChanged: () => undefined,
  })
  try {
    await awaitWithinTestBudget(answered.promise, "the head of the second connection")
    late.resolve(state(9))
    await new Promise((resolve) => setImmediate(resolve))
    expect(heads).toEqual([3])
  } finally {
    stop()
  }
})

test("#given two events in one chunk #when the first one unsubscribes #then no further callback arrives", async () => {
  const frames = [1, 2].map(
    (head) => `event: sync.advanced\ndata: ${JSON.stringify({ type: "sync.advanced", head: { seq: head } })}\n\n`,
  )
  const closed = Promise.withResolvers<void>()
  const twoFrames: typeof fetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).endsWith("/v1/sync/state")) return new Promise<Response>(() => undefined)
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(frames.join("")))
            controller.close()
            closed.resolve()
          },
        }),
      )
    },
    { preconnect: fetch.preconnect },
  )
  const transport = createHttpTransport({
    baseUrl: "http://sync.invalid",
    token: () => "tok",
    fetch: twoFrames,
    streamRetryMs: 1,
  })
  const calls: string[] = []
  const first = Promise.withResolvers<void>()
  const stop = transport.subscribe({
    onAdvanced: (head) => {
      calls.push(`advanced ${head}`)
      stop()
      first.resolve()
    },
    onConnected: (up) => calls.push(`connected ${up}`),
    onStateChanged: () => calls.push("changed"),
  })
  await awaitWithinTestBudget(first.promise, "the first event")
  await closed.promise
  await new Promise((resolve) => setImmediate(resolve))
  expect(calls).toEqual(["connected true", "advanced 1"])
})

test("the event stream delivers sync.advanced heads and reports the connection", async () => {
  const { server, a, b } = await pair()
  const heads: number[] = []
  const connected: boolean[] = []
  let stop: () => void = () => undefined
  const first = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("waited 10s for sync.advanced, never fired")), 10_000)
    stop = b.subscribe({
      onAdvanced: (head) => {
        heads.push(head)
        clearTimeout(timer)
        resolve()
      },
      onConnected: (up) => {
        connected.push(up)
        if (up) void pushOne(a, new TextEncoder().encode("live"), 0)
      },
      onStateChanged: () => undefined,
    })
  })
  await first
  stop()
  expect(heads).toEqual([1])
  expect(connected[0]).toBe(true)
  expect(await server.untilStreamsClosed()).toBe(0)
})

// #12280 R-A9 (wire): a revoke through the real route freezes the account; the stream announces it as
// `sync.state.changed`, the state route shows the flag, and a push is refused `stale_base`.
test("#given a subscribed device #when another device is signed out through the sign-out route #then the stream delivers a state change and pushes are refused stale_base", async () => {
  const { server, a, b } = await pair()
  let stop: () => void = () => undefined
  const changed = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("waited 10s for sync.state.changed, never fired")), 10_000)
    stop = a.subscribe({
      onAdvanced: () => undefined,
      onConnected: (up) => {
        if (up)
          void fetch(`${server.url}/v1/session/sign-out`, {
            method: "POST",
            headers: syncRequestHeaders(server.tokenOf("b")),
          })
      },
      onStateChanged: () => {
        clearTimeout(timer)
        resolve()
      },
    })
  })
  await changed
  stop()
  expect(server.freeze.pending).toBe(true)
  expect(await pushOne(a, new TextEncoder().encode("frozen"), 0)).toMatchObject({ ok: false, error: "stale_base" })
  await expect(b.pull(0, 500)).rejects.toMatchObject({ code: "device_revoked", status: 401 })
})

// The service refuses every sync route 426 client_update_required for an account whose keyring holds a
// phrase key unless the request declares the phrase capability; after phrase genesis no engine synced (#13691).
test("every request the engine sends, the event stream included, carries the contract version and the phrase capability, so a phrase account's floor admits it (#13691)", async () => {
  const { server, a, b } = await pair()
  let stop: () => void = () => undefined
  try {
    const advanced = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("waited 5s for sync.advanced over the floor, never fired")),
        5_000,
      )
      stop = b.subscribe({
        onAdvanced: () => {
          clearTimeout(timer)
          resolve()
        },
        onConnected: (up) => {
          if (up) void pushOne(a, new TextEncoder().encode("over the floor"), 0)
        },
        onStateChanged: () => undefined,
      })
    })

    await advanced
    const page = await b.pull(0, 500)
    await b.download(page.entries[0]?.objectId ?? "")
  } finally {
    stop()
  }

  const routes = new Set(
    server.requests.map(
      ({ method, path }) => `${method} ${path.replace(/^(\/v1\/sync\/(?:objects|uploads))\/.+$/, "$1/:id")}`,
    ),
  )
  expect([...routes].sort()).toEqual([
    "GET /v1/me/events",
    "GET /v1/sync/batches",
    "GET /v1/sync/objects/:id",
    "GET /v1/sync/state",
    "POST /v1/sync/batches",
    "POST /v1/sync/uploads",
    "PUT /v1/sync/uploads/:id",
  ])
  for (const request of server.requests)
    expect(request).toMatchObject({ version: SYNC_CONTRACT_VERSION, capabilities: SYNC_CAPABILITIES })
}, 15_000)
