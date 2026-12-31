import { createConnection, type Socket } from "node:net"

import { createJsonlLines } from "@oh-my-opencode/senpi-task/rpc-socket-client"

import type { ThreadSocketConnect } from "../thread/live-surface"
import { engineCode, nextActionFor, remoteFailure } from "./codes"
import type { RemoteFailure } from "./types"

/**
 * What the wire saw of one call on this device's operator endpoint: whether a frame of the watched (changing) types
 * was written, and the engine's first answer to one. A failure is judged by this, never by an error's wording.
 */
export type WireProbe = {
  sent: boolean
  answer?: { readonly success: boolean; readonly error: string }
  /** The engine's first refusal of any frame naming a session (a read included): it maps, never "unreachable". */
  refused?: string
}

const framesOf = (text: string): unknown[] =>
  text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
const field = (frame: unknown, name: string): unknown =>
  typeof frame === "object" && frame !== null ? Reflect.get(frame, name) : undefined

/** Every socket of the call records the frames of `watched` types it writes and the engine's answer to them. */
export const probing =
  (probe: WireProbe, watched: ReadonlySet<string>): ThreadSocketConnect =>
  (path): Socket => {
    const socket = createConnection(path)
    const ids = new Set<unknown>()
    const sessionFrames = new Set<unknown>()
    socket.write = new Proxy(socket.write, {
      apply: (write, self, args: unknown[]) => {
        const [chunk] = args
        if (typeof chunk === "string")
          for (const frame of framesOf(chunk)) {
            const type = field(frame, "type")
            if (field(frame, "sessionId") !== undefined) sessionFrames.add(field(frame, "id"))
            if (typeof type === "string" && watched.has(type)) {
              probe.sent = true
              ids.add(field(frame, "id"))
            }
          }
        return Reflect.apply(write, self, args)
      },
    })
    const lines = createJsonlLines()
    socket.on("data", (chunk: Buffer) => {
      for (const frame of lines(chunk).flatMap(framesOf)) {
        const error = field(frame, "errorCode") ?? field(frame, "error")
        const text = typeof error === "string" ? error : ""
        const success = field(frame, "success") === true
        if (probe.answer === undefined && ids.has(field(frame, "id"))) probe.answer = { success, error: text }
        if (probe.refused === undefined && !success && sessionFrames.has(field(frame, "id"))) probe.refused = text
      }
    })
    return socket
  }

// The engine's words for a session it does not hold.
const NO_SESSION: ReadonlySet<string> = new Set(["unknown_session", "session_not_found", "session_not_attached"])

// A failure carries codes only: an engine's or the transport's words can hold paths and other local text.
const engineErrorCode = (part: string | undefined): string | undefined =>
  part !== undefined && /^[a-z][a-z0-9_]*$/.test(part) ? part : undefined

function transportReason(error: unknown): string {
  const message = error instanceof Error ? error.message : ""
  if (message.startsWith("host_unavailable:")) return "not_running"
  if (message === "thread RPC request timed out") return "timeout"
  switch (field(error, "code")) {
    case "ECONNREFUSED":
    case "ENOENT":
      return "not_running"
    case "EPERM":
    case "EACCES":
      return "permission_denied"
    case "ETIMEDOUT":
    case "request_timeout":
      return "timeout"
    default:
      return "unreachable"
  }
}

/**
 * The engine's refusal of a frame, mapped as on the relay leg: its code comes first or after `open_failed:`
 * (`open_failed: model_unavailable: ...`), and the first part the shared engine mapping knows decides it.
 */
function engineRefusal(text: string, self: string): RemoteFailure {
  const parts = text.split(/:\s*/)
  if (parts[0] === "open_failed" && parts.length > 1) parts.shift()
  const reason =
    parts.find((part) => NO_SESSION.has(part) || engineCode(part).details?.["engine_code"] === undefined) ??
    engineErrorCode(parts[0]) ??
    "unsupported"
  if (parts.some((part) => NO_SESSION.has(part)))
    return remoteFailure(
      "not_found",
      `Device ${self} holds no session by that handle.`,
      "Call sessions.list or sessions.resolve for the session's current handle.",
      { details: { kind: "session", device: self, reason } },
    )
  const mapped = engineCode(reason)
  return remoteFailure(mapped.code, `This device's engine refused it (${reason}).`, nextActionFor(mapped.code), {
    details: { ...mapped.details, device: self, reason },
  })
}

/**
 * A call on this device's operator endpoint that threw, judged by its probe: an engine refusal maps as on the relay
 * leg; nothing changing written is host_unavailable (nothing ran); a changing frame written with no answer, or answered
 * and then lost, may have run, so it is unconfirmed and uncertain.
 */
export function wireFailure(probe: WireProbe, error: unknown, self: string, what: string): RemoteFailure {
  const reason = probe.sent ? "no_reply" : transportReason(error)
  if (probe.answer?.success === false) return engineRefusal(probe.answer.error, self)
  if (probe.refused !== undefined) return engineRefusal(probe.refused, self)
  if (!probe.sent)
    return remoteFailure(
      "host_unavailable",
      `This device's omo host could not be reached, so nothing ran there (${reason}).`,
      "Start omo on this device, then retry.",
      { details: { device: self, reason } },
    )
  return remoteFailure(
    "unconfirmed",
    `This device's omo host ${probe.answer === undefined ? "did not answer" : "answered but the reply was lost"} (${reason}); it may have ${what}.`,
    "Call sessions.list or sessions.resolve for this device before trying again.",
    { uncertain: true, details: { device: self, reason, phase: probe.answer === undefined ? "send" : "read_back" } },
  )
}
