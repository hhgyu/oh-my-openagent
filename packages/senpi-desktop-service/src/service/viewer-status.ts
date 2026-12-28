import { deadline } from "./deadline"
import { isRecord } from "./parse"
import { DesktopEngineRpcError } from "./rpc-client"
import type { Connection } from "./session-state"
import { VIEWER_STATUS_WAIT_MS } from "./timeouts"

export interface ViewerStatusRead {
  readonly connection: Connection | undefined
  readonly current: () => Connection | undefined
  /** The engine reported the user's stop. Also called for a reply nobody waits for any more. */
  readonly onSuspended: (connection: Connection) => void
  readonly signal?: AbortSignal | undefined
}

/**
 * Viewer metadata is best effort. Never revive a dead child just to paint the app, and never hold a tool
 * call for it: an abort or `VIEWER_STATUS_WAIT_MS` ends the wait only. The request itself is never
 * cancelled, because an engine that ignores `$/cancel` is killed. A reply that arrives after `current()`
 * moved to another connection is dropped.
 */
export async function readViewerStatus({
  connection,
  current,
  onSuspended,
  signal,
}: ViewerStatusRead): Promise<unknown> {
  if (connection?.rpc.alive !== true || signal?.aborted === true) return undefined
  const reply = connection.rpc.request("session.viewerStatus", {}).then((status) => {
    if (isRecord(status) && status.suspended === true) onSuspended(connection)
    return status
  })
  const aborted = Promise.withResolvers<undefined>()
  const onAbort = () => aborted.resolve(undefined)
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    const timedOut = `session.viewerStatus did not answer within ${VIEWER_STATUS_WAIT_MS} ms`
    const result = await Promise.race([deadline(reply, VIEWER_STATUS_WAIT_MS, timedOut), aborted.promise])
    return current() === connection ? result : undefined
  } catch (error) {
    if (error instanceof DesktopEngineRpcError && error.rpcCode === -32601) return undefined
    throw error
  } finally {
    signal?.removeEventListener("abort", onAbort)
  }
}
