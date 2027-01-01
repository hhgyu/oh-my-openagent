import { afterEach, describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  connectDeviceService,
  type DeviceService,
  deviceServiceEndpointPath,
  LocalApiError,
} from "../../device-service-core/src/index.ts"
import { startFakeOwner, type FakeOwner } from "../../device-service-core/test/local-api/conformance/fake-owner.ts"
import { defaultWorld } from "../../device-service-core/test/local-api/conformance/world.ts"
import {
  createCredentialStore,
  credentialId,
  type CredentialStore,
} from "../../omo-opencode/src/cli/service-auth/keystore"
import { heldCredentialLease, withCredentialLock } from "../../omo-opencode/src/cli/service-auth/credential-lock"
import type { Credentials } from "../../omo-opencode/src/cli/service-auth/protocol"
import { createSession, type DeviceServiceHandoff } from "../../omo-opencode/src/cli/service-auth/session"
import { signedOutMarkerPath, writeSignedOutMarker } from "../../omo-opencode/src/cli/service-auth/signed-out-marker"
import { fakeApi, memorySecrets, noOwnDevice, refusal } from "../../omo-opencode/src/cli/service-auth/test-support"
import { ACCOUNT_EXIT, runAccountVerb } from "../account-cli"
import { cliDeviceServiceHandoff, linkStoredSignIn } from "../device-service-handoff"

// Design D r9 sections 4-5, the omo CLI side: `omo login` and `omo account adopt` hand the keys they hold to the
// device service after the signed-out marker is gone; `omo account forget` (both forms) tells it to forget.

const owners: FakeOwner[] = []
const services: DeviceService[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const service of services.splice(0)) service.close()
  for (const owner of owners.splice(0)) await owner.stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omo-dsh-"))
  chmodSync(dir, 0o700)
  dirs.push(dir)
  return dir
}

const signedIn = (accountId?: string): Credentials => ({
  accessToken: "access-1",
  accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  refreshToken: "refresh-1",
  device: { id: "dev-self", name: "This Mac" },
  signingPrivateKey: generateKeyPairSync("ed25519")
    .privateKey.export({ format: "der", type: "pkcs8" })
    .toString("base64"),
  sealingPrivateKey: generateKeyPairSync("x25519")
    .privateKey.export({ format: "der", type: "pkcs8" })
    .toString("base64"),
  ...(accountId === undefined ? {} : { accountId }),
})

async function runningService(
  version = "0.1.3",
  behavior: Pick<Parameters<typeof startFakeOwner>[0], "mode" | "onWithheld"> = {},
) {
  const stateDir = join(temp(), "ds")
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const owner = await startFakeOwner({ stateDir, world: { ...defaultWorld(), service_version: version }, ...behavior })
  owners.push(owner)
  const connect = async () => {
    const service = await connectDeviceService({ version: "5.1.60", stateDir })
    services.push(service)
    return service
  }
  return { owner, stateDir, connect }
}

const me: typeof fetch = Object.assign(
  async (input: Parameters<typeof fetch>[0]) =>
    String(input).endsWith("/v1/me")
      ? Response.json({ account: { id: "acct_from_me" } })
      : new Response("{}", { status: 404 }),
  { preconnect: fetch.preconnect },
)

describe("the omo CLI device service hand-off", () => {
  test("a sign-in that names its account hands account and keys to the service", async () => {
    const s = await runningService()
    const credential = signedIn("acct_42")
    await cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: me,
      log: () => {},
    }).adopt(credential)
    expect(s.owner.state.adoptRequests).toEqual([
      expect.objectContaining({
        account: "acct_42",
        device: credential.device,
        signing_private_key: credential.signingPrivateKey,
      }),
    ])
  })

  test("a sign-in that names no account asks the service API with the in-memory token, never the store", async () => {
    const s = await runningService()
    await cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: me,
      log: () => {},
    }).adopt(signedIn())
    expect(s.owner.state.adoptRequests.map((request) => request["account"])).toEqual(["acct_from_me"])
  })

  test("with no running service a sign-in asks nothing and reports nothing", async () => {
    const lines: string[] = []
    let fetched = 0
    const counting: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        fetched += 1
        return me(input)
      },
      { preconnect: fetch.preconnect },
    )
    await cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: join(temp(), "ds"),
      fetch: counting,
      log: (line) => lines.push(line),
    }).adopt(signedIn())
    expect([fetched, lines]).toEqual([0, []])
  })

  test("forget tells a running service to forget the device", async () => {
    const s = await runningService()
    await cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: me,
      log: () => {},
    }).forget()
    expect(s.owner.state.log).toEqual(["device.forget"])
  })

  // #6503: the machine's device service holds its one account device; omo login reads it instead of minting another.
  test("machineDevice names the device a running service holds, parked included, and absent when no service runs", async () => {
    const s = await runningService()
    const handoff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: me,
      log: () => {},
    })
    expect(await handoff.machineDevice?.()).toEqual({ kind: "held", device: { id: "dev-self", name: "This Mac" } })
    s.owner.state.status = { ...s.owner.state.status, state: "sign_in_required" }
    expect(await handoff.machineDevice?.()).toEqual({ kind: "held", device: { id: "dev-self", name: "This Mac" } })
    const none = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: join(temp(), "ds"),
      fetch: me,
      log: () => {},
    })
    expect(await none.machineDevice?.()).toEqual({ kind: "absent" })
  })

  test("#given an endpoint file nothing answers #when machineDevice reads it #then it is not-responding, not absent", async () => {
    const stateDir = join(temp(), "ds")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    await Bun.write(deviceServiceEndpointPath(stateDir), "")
    const lines: string[] = []
    const handoff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir,
      fetch: me,
      log: (line) => lines.push(line),
      connect: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })
      },
    })
    const state = await handoff.machineDevice?.()
    expect(state?.kind).toBe("unknown")
    expect(state && state.kind === "unknown" ? state.reason : "").toContain("dead_endpoint")
    // #13096 review LOW: the sign-in refusal names the leftover file to remove, and nothing on stderr claims the opposite
    // ("treated as not running") just before it.
    expect(state && state.kind === "unknown" ? state.endpoint : "").toBe(deviceServiceEndpointPath(stateDir))
    expect(lines.filter((line) => line.includes("treated as not running"))).toEqual([])
  })

  test("a failure is reported on the log and never fails the sign-in or sign-out", async () => {
    const stateDir = join(temp(), "ds")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    // An endpoint file that exists but answers nothing a client can use.
    await Bun.write(deviceServiceEndpointPath(stateDir), "")
    const lines: string[] = []
    const handoff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir,
      fetch: me,
      log: (line) => lines.push(line),
      connect: async () => {
        throw new Error("handshake refused")
      },
    })
    await handoff.adopt(signedIn("acct_42"))
    await handoff.forget()
    expect(lines).toHaveLength(2)
  })
})

describe.skipIf(process.platform === "win32")("a relayd that died and left its endpoint file behind", () => {
  test("sign-in and every sign-out still succeed and omo account adopt says it did not hand over, each with one log line", async () => {
    const stateDir = join(temp(), "ds")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const endpoint = deviceServiceEndpointPath(stateDir)
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(endpoint, resolve))
    linkSync(endpoint, `${endpoint}.kept`)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    renameSync(`${endpoint}.kept`, endpoint)
    chmodSync(endpoint, 0o600)
    const lines: string[] = []
    const deviceService = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir,
      fetch: me,
      log: (line) => lines.push(line),
      connect: () => connectDeviceService({ version: "5.1.60", stateDir }),
    })
    let value = null as Credentials | null
    const store: CredentialStore = {
      read: async () => value,
      readAuthoritative: async () => value,
      write: async (next) => {
        value = next
      },
      clear: async () => {
        value = null
      },
    }
    const home = temp()
    const session = createSession({
      api: "http://127.0.0.1:9",
      store,
      home,
      beforeKeysDiscarded: async () => undefined,
      deviceService,
    })
    const signedInCredential = signedIn("acct_42")
    await session.save(signedInCredential)
    expect(value).toEqual(signedInCredential)
    await session.forget()
    expect(value).toBeNull()
    const adopt = await runAccountVerb(
      {
        api: "http://127.0.0.1:9",
        store,
        home,
        deviceService,
        pinDir: () => join(home, "pins"),
        readStdin: async () => JSON.stringify(signedIn("acct_42")),
        output: () => {},
        error: () => {},
      },
      ["adopt"],
    )
    expect(adopt).toBe(ACCOUNT_EXIT.handOverFailed)
    expect(lines).toHaveLength(3)
  })
})

describe("omo account verbs and the device service", () => {
  const EXPIRED = "2000-01-01T00:00:00.000Z"
  /** An account service that renews or refuses, and answers /v1/me only to the renewed token. */
  const accountService = (refresh: () => Response) =>
    fakeApi((request) => {
      const { pathname } = new URL(request.url)
      if (pathname === "/v1/session/refresh") return refresh()
      if (pathname === "/v1/me")
        return request.headers.get("authorization") === "Bearer renewed"
          ? Response.json({ account: { id: "acct_renewed" } })
          : refusal("unauthorized", undefined, 401)
      return noOwnDevice(request) ?? new Response("{}", { status: 404 })
    })
  const renewed = () =>
    Response.json({
      accessToken: "renewed",
      accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      refreshToken: "refresh-2",
    })

  test.each([
    ["is renewed", renewed, ACCOUNT_EXIT.ok, "adopted", ["acct_renewed"], 0],
    ["has ended", () => refusal("invalid_grant", undefined, 401), ACCOUNT_EXIT.ended, "ended", [], 1],
    [
      "cannot be renewed now",
      () => refusal("rate_limited", undefined, 429),
      ACCOUNT_EXIT.handOverFailed,
      "adopted",
      [],
      1,
    ],
  ])(
    "#given an adopted sign-in without an account whose token expired #when it %s #then the reply and the service agree (#16675)",
    async (_name, refresh, exit, key, accounts, notHanded) => {
      const s = await runningService()
      const api = accountService(refresh)
      const lines: string[] = []
      const replies: Record<string, unknown>[] = []
      const home = temp()
      const code = await runAccountVerb(
        {
          api,
          store: memorySecrets().store(api),
          home,
          deviceService: cliDeviceServiceHandoff({
            api,
            stateDir: s.stateDir,
            connect: s.connect,
            log: (line) => lines.push(line),
          }),
          pinDir: () => join(home, "pins"),
          readStdin: async () => JSON.stringify({ ...signedIn(), accessTokenExpiresAt: EXPIRED }),
          output: (line) => replies.push(JSON.parse(line)),
          error: () => {},
        },
        ["adopt"],
      )
      expect([code, replies.map((reply) => key in reply)]).toEqual([exit, [true]])
      expect(s.owner.state.adoptRequests.map((request) => request["account"])).toEqual(accounts)
      expect(lines.filter((line) => line.includes("handing this sign-in to it"))).toHaveLength(notHanded)
      expect(lines.join()).not.toContain("(401)")
    },
  )

  test.each([
    ["is renewed", renewed, "linked", ["acct_renewed"]],
    ["has ended", () => refusal("invalid_grant", undefined, 401), "signed_out", []],
  ] as const)(
    "#given a stored sign-in whose token expired #when omo remote enable links it and it %s #then the answer says so (#16675)",
    async (_name, refresh, answer, accounts) => {
      const s = await runningService()
      const api = accountService(refresh)
      const store = {
        secrets: memorySecrets().api,
        lockProbe: async () => "unlocked" as const,
        notice: () => {},
        home: temp(),
      }
      await createCredentialStore(api, store).write({ ...signedIn(), accessTokenExpiresAt: EXPIRED })
      const handoff = cliDeviceServiceHandoff({ api, stateDir: s.stateDir, connect: s.connect, log: () => {} })
      expect(await linkStoredSignIn(api, handoff, store)).toBe(answer)
      expect(s.owner.state.adoptRequests.map((request) => request["account"])).toEqual([...accounts])
    },
  )

  test.each([
    ["the account read refuses the token", 401, undefined],
    ["the device service refuses the keys", 200, "refused by the device service"],
  ])(
    "#given a hand-over where %s #when adopting and linking #then the sign-in stays saved and both answers say it was not handed over",
    async (_name, meStatus, adoptRefusal) => {
      const s = await runningService()
      const api = "http://127.0.0.1:9"
      const handoff = cliDeviceServiceHandoff({
        api,
        stateDir: s.stateDir,
        connect: async () => {
          const service = await s.connect()
          if (adoptRefusal === undefined) return service
          return {
            ...service,
            adopt: async () => Promise.reject(new LocalApiError("device_key_invalid", adoptRefusal)),
          }
        },
        fetch: Object.assign(async () => Response.json({ account: { id: "acct_from_me" } }, { status: meStatus }), {
          preconnect: fetch.preconnect,
        }),
        log: () => {},
      })
      const home = temp()
      const store = { secrets: memorySecrets().api, lockProbe: async () => "unlocked" as const, notice: () => {}, home }
      const replies: Record<string, unknown>[] = []
      const credential = signedIn()
      const code = await runAccountVerb(
        {
          api,
          store: createCredentialStore(api, store),
          home,
          deviceService: handoff,
          pinDir: () => join(home, "pins"),
          readStdin: async () => JSON.stringify(credential),
          output: (line) => replies.push(JSON.parse(line)),
          error: () => {},
        },
        ["adopt"],
      )
      expect(code).toBe(ACCOUNT_EXIT.handOverFailed)
      expect(replies).toEqual([expect.objectContaining({ adopted: true, handedOver: false })])
      expect((await createCredentialStore(api, store).read())?.refreshToken).toBe(credential.refreshToken)
      expect(await linkStoredSignIn(api, handoff, store)).toBe("not_linked")
    },
  )

  test.each([
    ["the service answers something invalid", new LocalApiError("protocol_violation", "a bad answer")],
    ["the service reports an internal failure", new LocalApiError("internal", "it failed")],
    ["the connection breaks under the request", new Error("write EPIPE")],
  ])("#given keys that were sent #when %s #then both answers say it is unknown", async (_name, failure) => {
    const s = await runningService()
    const api = "http://127.0.0.1:9"
    const handoff = cliDeviceServiceHandoff({
      api,
      stateDir: s.stateDir,
      connect: async () => ({ ...(await s.connect()), adopt: async () => Promise.reject(failure) }),
      log: () => {},
    })
    const home = temp()
    const store = { secrets: memorySecrets().api, lockProbe: async () => "unlocked" as const, notice: () => {}, home }
    const replies: Record<string, unknown>[] = []

    const code = await runAccountVerb(
      {
        api,
        store: createCredentialStore(api, store),
        home,
        deviceService: handoff,
        pinDir: () => join(home, "pins"),
        readStdin: async () => JSON.stringify(signedIn("acct_42")),
        output: (line) => replies.push(JSON.parse(line)),
        error: () => {},
      },
      ["adopt"],
    )

    expect([code, replies]).toEqual([
      ACCOUNT_EXIT.handOverFailed,
      [expect.objectContaining({ adopted: true, handedOver: "unknown" })],
    ])
    expect(await linkStoredSignIn(api, handoff, store)).toBe("link_unknown")
  })

  test("#given an endpoint file whose connection is refused #when adopting and linking #then both answers say it was not handed over", async () => {
    const stateDir = join(temp(), "ds")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    await Bun.write(deviceServiceEndpointPath(stateDir), "")
    const api = "http://127.0.0.1:9"
    const handoff = cliDeviceServiceHandoff({
      api,
      stateDir,
      connect: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })
      },
      log: () => {},
    })
    const home = temp()
    const store = { secrets: memorySecrets().api, lockProbe: async () => "unlocked" as const, notice: () => {}, home }
    const replies: Record<string, unknown>[] = []

    const code = await runAccountVerb(
      {
        api,
        store: createCredentialStore(api, store),
        home,
        deviceService: handoff,
        pinDir: () => join(home, "pins"),
        readStdin: async () => JSON.stringify(signedIn("acct_42")),
        output: (line) => replies.push(JSON.parse(line)),
        error: () => {},
      },
      ["adopt"],
    )

    expect([code, replies]).toEqual([
      ACCOUNT_EXIT.handOverFailed,
      [expect.objectContaining({ adopted: true, handedOver: false })],
    ])
    expect(await linkStoredSignIn(api, handoff, store)).toBe("not_linked")
  })

  test("#given a service that never answers the adoption #when the hand-over's limit passes #then the credential lock is free again and the answer is unknown", async () => {
    let withheld = Promise.withResolvers<void>()
    const s = await runningService("0.1.3", { mode: "silent-requests", onWithheld: () => withheld.resolve() })
    let passing = new AbortController()
    const limits: number[] = []
    const limit = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      limits.push(ms)
      passing = new AbortController()
      return passing.signal
    })
    onTestFinished(() => limit.mockRestore())
    const api = "http://127.0.0.1:9"
    const home = temp()
    const store = { secrets: memorySecrets().api, lockProbe: async () => "unlocked" as const, notice: () => {}, home }
    const heldAtConnect: boolean[] = []
    const handoff = cliDeviceServiceHandoff({
      api,
      stateDir: s.stateDir,
      connect: async () => {
        heldAtConnect.push(heldCredentialLease(api, home) !== undefined)
        return s.connect()
      },
      log: () => {},
    })
    const replies: Record<string, unknown>[] = []
    const verb = runAccountVerb(
      {
        api,
        store: createCredentialStore(api, store),
        home,
        deviceService: handoff,
        pinDir: () => join(home, "pins"),
        readStdin: async () => JSON.stringify(signedIn("acct_42")),
        output: (line) => replies.push(JSON.parse(line)),
        error: () => {},
      },
      ["adopt"],
    )
    await withheld.promise
    // Another credential command gives up on the lock after 15 s, so the send under it must end well before that.
    expect([heldAtConnect, limits.length, Math.max(...limits) <= 5_000]).toEqual([[false], 1, true])
    passing.abort()

    expect([await verb, replies]).toEqual([
      ACCOUNT_EXIT.handOverFailed,
      [expect.objectContaining({ adopted: true, handedOver: "unknown" })],
    ])
    await withCredentialLock(api, async () => undefined, home)
    withheld = Promise.withResolvers<void>()
    const linking = linkStoredSignIn(api, handoff, store)
    await withheld.promise
    passing.abort()
    expect(await linking).toBe("link_unknown")
  })

  test.each([
    ["names its account", "is replaced", "acct_42", "not_linked"],
    ["names its account", "is signed out", "acct_42", "signed_out"],
    ["names no account", "is replaced", undefined, "not_linked"],
    ["names no account", "is signed out", undefined, "signed_out"],
  ] as const)(
    "#given a sign-in that %s #when it %s while the hand-over is in flight #then its keys are never adopted",
    async (_name, change, accountId, answer) => {
      const s = await runningService()
      const api = "http://127.0.0.1:9"
      const home = temp()
      const store = { secrets: memorySecrets().api, lockProbe: async () => "unlocked" as const, notice: () => {}, home }
      const original = signedIn(accountId)
      const session = createSession({
        api,
        store: createCredentialStore(api, store),
        home,
        beforeKeysDiscarded: async () => undefined,
      })
      await session.save(original)
      // The same keys signed in again: only the stored generation tells the two sign-ins apart.
      const interrupt = async () => {
        await session.forget()
        if (change === "is replaced") await session.save(original)
      }
      const handoff = cliDeviceServiceHandoff({
        api,
        stateDir: s.stateDir,
        connect: s.connect,
        fetch: Object.assign(
          async (input: Parameters<typeof fetch>[0]) => {
            await interrupt()
            return me(input)
          },
          { preconnect: fetch.preconnect },
        ),
        log: () => {},
      })
      // A sign-in that names its account asks the service nothing, so it changes as the hand-over begins.
      const deviceService: Pick<DeviceServiceHandoff, "adopt"> =
        accountId === undefined
          ? handoff
          : {
              adopt: async (...args) => {
                await interrupt()
                return handoff.adopt(...args)
              },
            }

      expect(await linkStoredSignIn(api, deviceService, store)).toBe(answer)
      expect(s.owner.state.adoptRequests).toEqual([])
    },
  )

  test("#given an account read that never answers #when its limit passes #then the hand-off ends and says so", async () => {
    const s = await runningService()
    const passing = new AbortController()
    const limits: number[] = []
    const limit = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      limits.push(ms)
      return passing.signal
    })
    onTestFinished(() => limit.mockRestore())
    const asked = Promise.withResolvers<void>()
    const stalled = (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
        asked.resolve()
      })
    const lines: string[] = []
    let ended = false
    const handOff = cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      connect: s.connect,
      fetch: Object.assign(stalled, { preconnect: fetch.preconnect }),
      log: (line) => lines.push(line),
    })
      .adopt(signedIn())
      .finally(() => {
        ended = true
      })
    await asked.promise
    // The reply of `omo account adopt` waits for this, so the read may hold it back for ten seconds at most.
    expect([ended, limits.length, Math.max(...limits) <= 10_000]).toEqual([false, 1, true])
    passing.abort(new DOMException("the account read limit passed", "TimeoutError"))
    expect(await handOff).toBe("not_handed_over")
    expect(lines.join()).toContain("the account read limit passed")
  })

  test.each([
    ["names its account", "acct_42", true],
    ["finds no device service", undefined, false],
  ])("#given a sign-in that %s #then nothing is renewed (#16675)", async (_name, account, running) => {
    const s = running ? await runningService() : { stateDir: join(temp(), "ds"), connect: undefined }
    let asked = 0
    await cliDeviceServiceHandoff({
      api: "http://127.0.0.1:9",
      stateDir: s.stateDir,
      ...(s.connect === undefined ? {} : { connect: s.connect }),
      fetch: me,
      log: () => {},
    }).adopt(signedIn(account), async () => {
      asked += 1
      return null
    })
    expect(asked).toBe(0)
  })

  function machine(initial: Credentials | null) {
    const home = temp()
    const api = "http://127.0.0.1:9"
    let value = initial
    const store: CredentialStore = {
      read: async () => value,
      readAuthoritative: async () => value,
      write: async (next) => {
        value = next
      },
      clear: async () => {
        value = null
      },
    }
    const markerPath = signedOutMarkerPath(home, credentialId(api))
    const events: string[] = []
    const handed: Credentials[] = []
    const deviceService: DeviceServiceHandoff = {
      adopt: async (credentials) => {
        events.push(`adopt marker=${existsSync(markerPath) ? "present" : "absent"}`)
        handed.push(credentials)
      },
      forget: async () => {
        events.push("forget")
      },
    }
    const account = (args: string[], stdin = "") =>
      runAccountVerb(
        {
          api,
          store,
          home,
          deviceService,
          pinDir: () => join(home, "pins"),
          readStdin: async () => stdin,
          output: () => {},
          error: () => {},
        },
        args,
      )
    return { account, markerPath, events, handed }
  }

  test("adopt deletes the signed-out marker, then hands the adopted keys over", async () => {
    const m = machine(null)
    await writeSignedOutMarker(m.markerPath, "dev-old")
    const incoming = signedIn("acct_42")
    expect(await m.account(["adopt"], JSON.stringify(incoming))).toBe(ACCOUNT_EXIT.ok)
    expect(m.events).toEqual(["adopt marker=absent"])
    expect(m.handed.map((credential) => credential.device.id)).toEqual(["dev-self"])
  })

  test("forget forgets the device", async () => {
    const m = machine(signedIn("acct_42"))
    expect(await m.account(["forget"])).toBe(ACCOUNT_EXIT.ok)
    expect(m.events).toEqual(["forget"])
  })

  test("forget --device forgets the device", async () => {
    const m = machine(signedIn("acct_42"))
    expect(await m.account(["forget", "--device", "dev-self"])).toBe(ACCOUNT_EXIT.ok)
    expect(m.events).toEqual(["forget"])
  })

  test("forget --device naming another device is no sign-out and forgets nothing", async () => {
    const m = machine(signedIn("acct_42"))
    expect(await m.account(["forget", "--device", "dev-other"])).toBe(ACCOUNT_EXIT.conflict)
    expect(m.events).toEqual([])
  })
})
