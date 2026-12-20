import type { AttachedTask, AttachedTaskSettlement } from "./scheduler-context"

export type SettlementMailbox = ReturnType<typeof createSettlementMailbox>

// Admission and the frontier take turns waiting. Subscribe once per child, so an
// unfinished sibling never retains the results of earlier Promise.race calls.
export function createSettlementMailbox(isAttached: (task: AttachedTask) => boolean) {
  const queue: { task: AttachedTask; settled: AttachedTaskSettlement }[] = []
  let changed = false
  let cancelled = false
  let wake: (() => void) | undefined
  let residency: { signal: Promise<void>; fired: boolean } | undefined

  return {
    settle(task: AttachedTask, settled: AttachedTaskSettlement): void {
      if (cancelled || !isAttached(task)) return
      queue.push({ task, settled })
      wake?.()
    },
    changed: (): void => {
      changed = true
      wake?.()
    },
    cancel(): void {
      cancelled = true
      queue.length = 0
      wake?.()
    },
    async next(signal?: Promise<void>): Promise<{ task: AttachedTask; settled: AttachedTaskSettlement } | null> {
      if (signal !== undefined && residency?.signal !== signal) {
        const watched = { signal, fired: false }
        residency = watched
        void signal.then(() => {
          watched.fired = true
          if (residency === watched) wake?.()
        })
      }
      while (!cancelled) {
        const entry = queue.shift()
        if (entry !== undefined) {
          if (isAttached(entry.task)) return entry
          continue
        }
        if (changed || (signal !== undefined && residency?.signal === signal && residency.fired)) {
          changed = false
          return null
        }
        const waiter = Promise.withResolvers<void>()
        wake = waiter.resolve
        await waiter.promise
        wake = undefined
      }
      return null
    },
  }
}
