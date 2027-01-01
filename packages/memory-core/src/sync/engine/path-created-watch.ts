// Waits for a file that does not exist yet (the memory repository's HEAD reflog before its first commit). The watch
// sits on the nearest directory that does exist and moves one level down each time the next one appears. After each
// arming one bounded late state check covers an event lost in the instant the watch becomes active; nothing here polls.

import { dirname } from "node:path"
import { existsSync, watch } from "../../fs/resilient"

type FSWatcher = ReturnType<typeof watch>
export type WatchDirectory = (
  path: string,
  options: { readonly persistent: boolean },
  listener: () => void,
) => FSWatcher

// An append in the instant after fs.watch() returned was missed 9 times in 30 (measured in ../runner/sync-runner.ts); every
// later one was delivered. One re-check 50 ms after arming looks past that instant without becoming a poll.
export const WATCH_RECHECK_MS = 50

export interface WatchPathCreatedOptions {
  /** Test seam for the one-shot late re-check; defaults to setTimeout. */
  readonly setTimeout?: (run: () => void, ms: number) => unknown
  readonly clearTimeout?: (handle: unknown) => void
}

function nearestExisting(path: string): string {
  let dir = dirname(path)
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  return dir
}

/**
 * Calls `onCreated` once when `target` exists, at once or when it appears, and answers the stop. After arming a watch the state is looked at again, and once more after a short delay if no event
 * came first, so an appearance between checks or at a watch error still reaches `onCreated`. A watch that cannot be
 * kept reports through `onError`.
 */
export function watchPathCreated(
  target: string,
  onCreated: () => void,
  watchDirectory: WatchDirectory = watch,
  onError?: (error: unknown) => void,
  options: WatchPathCreatedOptions = {},
): () => void {
  let watcher: FSWatcher | null = null
  let watchedDir: string | null = null
  let recheck: unknown
  let stopped = false
  const setTimer = options.setTimeout ?? ((run: () => void, ms: number) => setTimeout(run, ms))
  const clearTimer =
    options.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  const cancelRecheck = (): void => {
    if (recheck === undefined) return
    clearTimer(recheck)
    recheck = undefined
  }
  const stop = (): void => {
    stopped = true
    cancelRecheck()
    watcher?.close()
    watcher = null
    watchedDir = null
  }
  const created = (): void => {
    stop()
    onCreated()
  }
  const scheduleRecheck = (dir: string): void => {
    cancelRecheck()
    const handle = setTimer(() => {
      recheck = undefined
      if (stopped) return
      if (existsSync(target)) {
        created()
        return
      }
      if (nearestExisting(target) !== dir) arm()
    }, WATCH_RECHECK_MS)
    if (typeof handle === "object" && handle !== null) {
      const unref = (handle as { unref?: unknown }).unref
      if (typeof unref === "function") unref.call(handle)
    }
    recheck = handle
  }
  const handleEvent = (): void => {
    if (stopped) return
    cancelRecheck()
    if (existsSync(target)) {
      created()
      return
    }
    arm()
  }
  const arm = (): void => {
    if (stopped) return
    if (existsSync(target)) {
      created()
      return
    }
    const dir = nearestExisting(target)
    if (watcher !== null && watchedDir === dir) return
    cancelRecheck()
    const previous = watcher
    watcher = null
    watchedDir = null
    previous?.close()
    let next: FSWatcher
    try {
      next = watchDirectory(dir, { persistent: false }, handleEvent)
    } catch (error) {
      if (stopped) return
      if (existsSync(target)) created()
      else onError?.(error)
      return
    }
    if (stopped) {
      next.close()
      return
    }
    watcher = next
    watchedDir = dir
    next.on("error", (error) => {
      if (stopped || watcher !== next) return
      watcher = null
      watchedDir = null
      cancelRecheck()
      next.close()
      if (existsSync(target)) created()
      else onError?.(error)
    })
    // After arming, look at the state again and act on what changed while it was being armed.
    if (existsSync(target)) {
      created()
    } else if (nearestExisting(target) !== dir) {
      arm()
      return
    }
    if (!stopped) scheduleRecheck(dir)
  }

  arm()
  return stop
}
