import { createConnection } from "node:net"
import type { ThreadSocketConnect } from "../thread/live-surface"
import type { ThreadHost, ThreadHostSession, ThreadHostView } from "../thread/tools/ports"
import { handleOf } from "./seams"
import type { DeviceRow, SessionRow } from "./types"

const HOST_UNAVAILABLE = "host_unavailable:"
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)

const updatedMs = (session: ThreadHostSession): number => {
  const stamp =
    text(session.updatedAt) ?? text(session.updated_at) ?? text(session.createdAt) ?? text(session.created_at)
  const parsed = stamp === undefined ? Number.NaN : Date.parse(stamp)
  return Number.isNaN(parsed) ? 0 : parsed
}

export type LocalSessionListing = { readonly rows: readonly SessionRow[]; readonly complete: boolean }

/** An engine that did not answer and may hold sessions: one that is dead or has no socket here holds none. */
export const mayHoldUnlisted = (engine: ThreadHostView["hosts"][number]): boolean =>
  engine.alive === false &&
  engine.reason !== "dead" &&
  !(typeof engine.error === "string" && engine.error.startsWith(HOST_UNAVAILABLE))

/**
 * This device's sessions as listing rows, read from its own operator endpoint (#13787): the service's listing does not
 * carry the asking device's sessions, and every member serves them locally by durable id, which is their handle. A
 * session its host is closing or has closed is `ended`; any other one the host holds is `running`, as the service's
 * listing marks a session an engine holds. An engine that may hold unlisted sessions makes the list incomplete without
 * discarding sessions from the endpoints that answered.
 */
export async function localSessionRows(
  hostOn: (connect: ThreadSocketConnect) => Promise<ThreadHost>,
  self: DeviceRow,
): Promise<LocalSessionListing> {
  let sessions: readonly ThreadHostSession[]
  let complete = true
  try {
    const host = await hostOn((path) => createConnection(path))
    if (host.listView === undefined) {
      sessions = await host.listSessions()
    } else {
      const view = await host.listView({ offline: true })
      complete = !view.hosts.some(mayHoldUnlisted)
      sessions = view.sessions
    }
  } catch (error) {
    // No operator endpoint running here holds no session; any other failure leaves this device unanswered.
    return { rows: [], complete: error instanceof Error && error.message.startsWith(HOST_UNAVAILABLE) }
  }
  const rows = sessions.map((session): SessionRow => {
    const durable = session.durableSessionId ?? session.sessionId
    const name = text(session.name) ?? ""
    return {
      thread: handleOf(self.id, durable),
      durable_id: durable,
      name,
      title: name,
      device: self,
      project: session.cwd,
      path: session.sessionPath ?? "",
      state: session.status === "closing" || session.status === "closed" ? "ended" : "running",
      archived: session.archived === true,
      ...(session.model === undefined ? {} : { model: `${session.model.provider}/${session.model.id}` }),
      updated_ms: updatedMs(session),
      source: "live",
    }
  })
  return { rows, complete }
}
