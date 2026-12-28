import { DesktopEngineAbiMismatchError } from "@oh-my-opencode/senpi-desktop-engine"
import {
  type AuditEvent,
  type DesktopCapabilities,
  ENGINE_ABI,
  type EngineMethod,
  PROTOCOL_VERSION,
  type StopPathStatus,
} from "@oh-my-opencode/senpi-desktop-protocol"
import { type ChildFactory, engineChildFactory } from "./child"
import { ControlGrants } from "./control-grants"
import { deadline } from "./deadline"
import { FullAccessConsent, isGlobalInput } from "./global-input"
import { type Listener, NotificationHub, type Unsubscribe } from "./notifications"
import { isDesktopCapabilities, isStopPathStatus, parseHello, parseSessionOpened, toCapabilities } from "./parse"
import { type CallOptions, DesktopEngineRpcError, DesktopServiceError, isRefusal, RpcClient } from "./rpc-client"
import {
  CAPABILITIES_TIMEOUT_MS,
  CLOSE_TIMEOUT_MS,
  HEARTBEAT_MS,
  REVOKE_TIMEOUT_MS,
  START_TIMEOUT_MESSAGE,
  START_TIMEOUT_MS,
} from "./timeouts"
import type { Connection, DesiredSession, DesktopSessionOpenParams } from "./session-state"
import { sessionOpenWire } from "./session-open-wire"
import { readViewerStatus } from "./viewer-status"

export interface DesktopServiceOptions {
  readonly createChild?: ChildFactory
  /** The session's live full-access decision (#10022); absent counts as not full access. */
  readonly fullAccess?: () => boolean
}

/**
 * JSON-RPC client over one lazy engine child per agent session. `open`/`close` (and the lazy restart)
 * are serialized; calls run concurrently because the engine serializes mutations itself.
 */
export class DesktopService {
  readonly #createChild: ChildFactory
  readonly #hub = new NotificationHub()
  #lifecycle: Promise<unknown> = Promise.resolve()
  #connection: Connection | undefined
  #desired: DesiredSession | undefined
  readonly #grants = new ControlGrants()
  readonly #consent: FullAccessConsent
  /**
   * The user's stop, held by the host: only a stop sets it and only a successful resume clears it (#10788).
   * Every engine answer that shows the stop counts, because the engine may be gone before it announces one.
   */
  #stopLatched = false
  /** Successful resumes so far: an answer to a request older than the last one says nothing about a stop after it. */
  #resumes = 0

  constructor(options: DesktopServiceOptions = {}) {
    this.#createChild = options.createChild ?? engineChildFactory()
    this.#consent = new FullAccessConsent(this.#grants, options.fullAccess ?? (() => false))
    this.#hub.onStopPathChange((status) => {
      if (status.suspended) this.#stopLatched = true
    })
  }

  onAudit(listener: Listener<AuditEvent>): Unsubscribe {
    return this.#hub.onAudit(listener)
  }

  onStopPathChange(listener: Listener<StopPathStatus>): Unsubscribe {
    return this.#hub.onStopPathChange(listener)
  }

  /**
   * Failures no caller awaits: a malformed notification, a failed heartbeat or best-effort revoke, and
   * anything passed to `reportError`. A host must subscribe, or these are lost.
   */
  onError(listener: Listener<Error>): Unsubscribe {
    return this.#hub.onError(listener)
  }

  /** Starts the engine when none runs, then opens (or reconfigures) the desktop session. */
  open(params: DesktopSessionOpenParams): Promise<DesktopCapabilities> {
    return this.#serialize(async () => {
      const normalized = { ...params, showCursor: params.showCursor ?? true }
      this.#desired = { params: normalized, chord: this.#desired?.chord }
      const live = this.#connection
      if (live?.rpc.alive === true) return this.#openSession(live, normalized)
      if (live !== undefined) this.#drop(live)
      return (await this.#start(this.#desired)).capabilities
    })
  }

  /** Arms the stop path for `chord`; repeating the same chord only reads the status. */
  ensureStopPath(chord: string): Promise<StopPathStatus> {
    return this.#serialize(async () => {
      const connection = await this.#liveLocked()
      if (connection.armedChord === chord) return this.#stopPath(connection, "stopPath.status", {})
      const status = await this.#stopPath(connection, "stopPath.start", { chord })
      connection.armedChord = chord
      if (this.#desired !== undefined) this.#desired.chord = chord
      return status
    })
  }

  async call(method: EngineMethod, params: unknown, options: CallOptions = {}): Promise<unknown> {
    const resumes = this.#resumes
    const connection = await this.#live()
    try {
      return await this.#send(connection, method, params, options)
    } catch (error) {
      if (isRefusal(error, "Suspended")) this.#sawStop(connection, resumes)
      throw error
    }
  }

  async #send(connection: Connection, method: EngineMethod, params: unknown, options: CallOptions): Promise<unknown> {
    await this.#consent.fence(connection)
    const request = () => connection.rpc.request(method, params, options)
    if (method === "control.grant") return this.#grants.grant(request, options.signal?.aborted === true)
    if (method === "control.revoke") return this.#grants.revoke(request)
    if (isGlobalInput(method, params)) return this.#consent.send(connection, method, params, options)
    return request()
  }

  /** Reports a failure nobody awaits (a best-effort revoke) to `onError` listeners instead of dropping it. */
  reportError(error: unknown): void {
    this.#hub.emitError(error instanceof Error ? error : new Error(String(error)))
  }

  /**
   * `control.revoke`, best effort (#9651 B5b), sent only while a grant this service asked for may be
   * live (one sent and not yet covered by a revoke that succeeded), so a run or turn end without one
   * adds nothing to the engine's audit, and a revoke that failed or was dropped is sent again later. The request is written
   * before this returns, so it reaches the engine's serial queue ahead of anything sent afterwards;
   * callers need not wait for the reply. A failure is reported through the error hub, and
   * `session.close` stays the backstop that always releases the grant.
   */
  revokeControl(): Promise<void> {
    const connection = this.#connection
    if (connection === undefined || !connection.rpc.alive || !this.#grants.possiblyLive) return Promise.resolve()
    return this.#grants
      .revoke(() => connection.rpc.request("control.revoke", {}, { timeoutMs: REVOKE_TIMEOUT_MS }))
      .then(
        () => undefined,
        (error: unknown) => {
          if (error instanceof DesktopServiceError || error instanceof DesktopEngineRpcError) {
            this.#hub.emitError(error)
            return
          }
          throw error
        },
      )
  }

  async capabilities(): Promise<DesktopCapabilities> {
    const result = await this.call("capabilities", {}, { timeoutMs: CAPABILITIES_TIMEOUT_MS })
    if (!isDesktopCapabilities(result)) throw malformed("capabilities")
    return toCapabilities(result)
  }

  /** Reads the live stop-path state; it never arms or latches anything. */
  async stopPathStatus(): Promise<StopPathStatus> {
    return this.#stopPath(await this.#live(), "stopPath.status", {})
  }

  /** Best-effort viewer metadata for the host; see `readViewerStatus`. */
  viewerStatus(signal?: AbortSignal): Promise<unknown> {
    const resumes = this.#resumes
    return readViewerStatus({
      connection: this.#connection,
      current: () => this.#connection,
      onSuspended: (connection) => this.#sawStop(connection, resumes),
      signal,
    })
  }

  async stop(): Promise<StopPathStatus> {
    return this.#stopPath(await this.#live(), "stopPath.stop", { source: "host-relay" })
  }

  async resume(): Promise<StopPathStatus> {
    const connection = await this.#live()
    return this.#stopPath(connection, "stopPath.resume", { token: connection.resumeToken })
  }

  /**
   * Latches the stop that `connection` showed in the answer to a request sent after `resumes` resumes. After a later
   * resume that answer may show the old stop or a new one, so the engine is asked again, and without an answer it
   * counts as new. A connection that is closing is not asked: its close checks for a stop after this answer.
   */
  #sawStop(connection: Connection, resumes: number): void {
    if (resumes === this.#resumes) {
      this.#stopLatched = true
    } else if (this.#connection === connection) {
      this.#stopPath(connection, "stopPath.status", {}).catch((error: unknown) => {
        this.#stopLatched = true
        this.#background(error)
      })
    }
  }

  /** Asks the engine for a stop it has not announced yet: it announces a stop chord only with the next heartbeat. */
  #checkStop(connection: Connection): void {
    this.#stopPath(connection, "stopPath.status", {}).catch((error: unknown) => this.#background(error))
  }

  /** Closes the session and lets the engine exit at EOF; kills it after `CLOSE_TIMEOUT_MS`. */
  close(): Promise<void> {
    return this.#serialize(async () => {
      this.#desired = undefined
      const connection = this.#connection
      if (connection === undefined) return
      this.#drop(connection)
      // A crashed or killed engine has no session left to close.
      if (!connection.rpc.alive) return
      const graceful = async () => {
        connection.rpc.cancelHolds()
        // No heartbeat runs any more. The first check counts when the close is stuck and the child is killed, the
        // second one for a stop during the close; the engine answers it before it exits. Neither is waited for.
        this.#checkStop(connection)
        await connection.rpc.request("session.close", {})
        this.#checkStop(connection)
        connection.rpc.end()
        await connection.rpc.exited
      }
      try {
        await deadline(graceful(), CLOSE_TIMEOUT_MS, "Timed out closing desktop engine")
      } finally {
        connection.rpc.kill()
      }
    })
  }

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#lifecycle.then(work)
    // The chain only orders lifecycle steps; each caller receives its own outcome through `run`.
    this.#lifecycle = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  #live(): Promise<Connection> {
    const live = this.#connection
    return live?.rpc.alive === true ? Promise.resolve(live) : this.#serialize(() => this.#liveLocked())
  }

  /** The live connection, or a fresh child replaying the desired session; caller holds the lifecycle chain. */
  async #liveLocked(): Promise<Connection> {
    const current = this.#connection
    if (current?.rpc.alive === true) return current
    // A killed child whose `close` event has not arrived yet is already unusable.
    if (current !== undefined) this.#drop(current)
    if (this.#desired === undefined) throw new DesktopServiceError("Closed", "desktop session is not open")
    return (await this.#start(this.#desired)).connection
  }

  async #start(desired: DesiredSession): Promise<{ connection: Connection; capabilities: DesktopCapabilities }> {
    const rpc: RpcClient = new RpcClient(await this.#createChild(), {
      onNotification: (method, params) => this.#hub.dispatch(method, params),
      onExit: () => {
        if (this.#connection?.rpc === rpc) this.#drop(this.#connection)
      },
    })
    const connection: Connection = { rpc, resumeToken: "", features: [], armedChord: undefined, heartbeat: undefined }
    try {
      const capabilities = await deadline(this.#handshake(connection, desired), START_TIMEOUT_MS, START_TIMEOUT_MESSAGE)
      this.#connection = connection
      connection.heartbeat = setInterval(() => this.#heartbeat(connection), HEARTBEAT_MS)
      return { connection, capabilities }
    } catch (error) {
      rpc.kill()
      throw error
    }
  }

  /** `engine.hello` with the ABI check, `session.open`, then the stop path state the previous child had. */
  async #handshake(connection: Connection, desired: DesiredSession): Promise<DesktopCapabilities> {
    const hello = parseHello(await connection.rpc.request("engine.hello", {}))
    if (hello === undefined) throw malformed("engine.hello")
    if (hello.abi !== ENGINE_ABI || hello.protocolVersion !== PROTOCOL_VERSION) {
      throw new DesktopEngineAbiMismatchError(connection.rpc.enginePath, {
        abi: hello.abi,
        protocolVersion: hello.protocolVersion,
      })
    }
    connection.features = hello.features
    const capabilities = await this.#openSession(connection, desired.params)
    if (desired.chord !== undefined) {
      await this.#stopPath(connection, "stopPath.start", { chord: desired.chord })
      connection.armedChord = desired.chord
    }
    if (this.#stopLatched) {
      // A restart must not lift the user's stop latch; the new child's own status never clears it.
      await this.#stopPath(connection, "stopPath.stop", { source: "host-relay" })
    }
    return capabilities
  }

  async #openSession(connection: Connection, params: DesktopSessionOpenParams): Promise<DesktopCapabilities> {
    const wire = sessionOpenWire(params, connection.features)
    const reply = await connection.rpc.request("session.open", wire, { timeoutMs: START_TIMEOUT_MS })
    const opened = parseSessionOpened(reply)
    if (opened === undefined) throw malformed("session.open")
    // The token stays inside the service: only `resume()` sends it back.
    connection.resumeToken = opened.resumeToken
    return opened.capabilities
  }

  async #stopPath(connection: Connection, method: EngineMethod, params: object): Promise<StopPathStatus> {
    // The latch follows the order in which the engine wrote its answers and announcements, so it moves while each is read.
    const onResult = (status: unknown) => {
      if (!isStopPathStatus(status)) return
      if (status.suspended) {
        this.#stopLatched = true
      } else if (method === "stopPath.resume") {
        this.#stopLatched = false
        this.#resumes += 1
      }
    }
    const status = await connection.rpc.request(method, params, { onResult })
    if (!isStopPathStatus(status)) throw malformed(method)
    return status
  }

  #heartbeat(connection: Connection): void {
    connection.rpc.request("stopPath.heartbeat", {}).catch((error: unknown) => this.#background(error))
  }

  /** The failure of a request nobody awaits. */
  #background(error: unknown): void {
    // `Closed` means the child is gone; its exit already dropped the connection.
    if (error instanceof DesktopServiceError && error.code === "Closed") return
    if (error instanceof DesktopServiceError || error instanceof DesktopEngineRpcError) {
      this.#hub.emitError(error)
      return
    }
    throw error
  }

  #drop(connection: Connection): void {
    clearInterval(connection.heartbeat)
    if (this.#connection === connection) this.#connection = undefined
  }
}

function malformed(method: string): DesktopServiceError {
  return new DesktopServiceError("Internal", `desktop engine sent a malformed ${method} result`)
}
