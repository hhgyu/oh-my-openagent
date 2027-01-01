export const SESSION_READ_TIMEOUT_MS = 30_000

/**
 * Settles with `read`, or rejects once the caller is aborted or `timeoutMs` has passed. An SDK read that never
 * answers would otherwise hold its caller, and whatever the caller has reserved, past both.
 */
export function boundedRead<T>(read: Promise<T>, abort: AbortSignal | undefined, timeoutMs: number): Promise<T> {
  const stop = Promise.withResolvers<never>()
  const onAbort = (): void => stop.reject(new Error("Task aborted."))
  const timer = setTimeout(() => stop.reject(new Error(`Session read got no answer within ${timeoutMs}ms`)), timeoutMs)
  if (abort?.aborted) onAbort()
  else abort?.addEventListener("abort", onAbort, { once: true })
  return Promise.race([read, stop.promise]).finally(() => {
    clearTimeout(timer)
    abort?.removeEventListener("abort", onAbort)
  })
}
