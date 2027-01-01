import { dirname, join } from "node:path"
import { existsSync, statSync, watch } from "../../fs/resilient"
import { WATCH_RECHECK_MS, watchPathCreated } from "./path-created-watch"

type FSWatcher = ReturnType<typeof watch>
export type WatchFile = (
  path: string,
  options: { readonly persistent: boolean },
  listener: (eventType?: string) => void,
) => FSWatcher
export type WatchCreated = (target: string, onCreated: () => void, onError: (error: unknown) => void) => () => void
/** Runs `run` once after the window in which a fresh watch can miss a change; answers the cancel. */
export type AfterWatchWindow = (run: () => void) => () => void
/** Which file is at `path`, `undefined` for none. A watch stays on the file it was armed on when another replaces it. */
export type FileIdentity = (path: string) => string | undefined

const fileIdentity: FileIdentity = (path) => {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false })
  return stats === undefined ? undefined : `${stats.dev}:${stats.ino}`
}

const afterRecheckDelay: AfterWatchWindow = (run) => {
  const timer = setTimeout(run, WATCH_RECHECK_MS)
  timer.unref()
  return () => clearTimeout(timer)
}

// A HEAD that keeps vanishing and reappearing while its watch is armed must not recurse without bound.
const MAX_REARMS_WITHOUT_EVENT = 6

/**
 * Watches a memory repository's HEAD reflog for local commits. If the reflog does not exist yet
 * (for example, when the repository was created in the same session),
 * arms a creation watch on the nearest existing directory under the repository and upgrades to a
 * direct reflog watch as soon as the first commit lands. Also re-arms after atomic rename
 * replacement (such as `git reflog expire`).
 */
export function watchHeadLog(
  gitDir: string,
  onChange: () => void,
  warn: (message: string) => void,
  watchFile: WatchFile = watch,
  watchCreated: WatchCreated = (target, onCreated, onError) => watchPathCreated(target, onCreated, watch, onError),
  afterWatchWindow: AfterWatchWindow = afterRecheckDelay,
  identify: FileIdentity = fileIdentity,
): () => void {
  const headLogPath = join(gitDir, "logs", "HEAD")
  let stopped = false
  let directWatcher: FSWatcher | null = null
  let stopCreatedWatch: (() => void) | null = null
  let cancelWindowCheck: (() => void) | null = null
  // A direct watch failed while the reflog exists and its replacement has not delivered an event yet.
  let recovering = false
  let rearmsWithoutEvent = 0

  const reflogIdentity = (): string | undefined => identify(headLogPath)

  const closeDirect = (): void => {
    cancelWindowCheck?.()
    cancelWindowCheck = null
    directWatcher?.close()
    directWatcher = null
  }
  const closeCreated = (): void => {
    stopCreatedWatch?.()
    stopCreatedWatch = null
  }
  const stop = (): void => {
    stopped = true
    closeDirect()
    closeCreated()
  }
  const cannotWatch = (error: unknown): void => {
    warn(
      `memory sync: cannot watch ${headLogPath} for local commits (${String(error)}); local edits sync on the next stream event or restart`,
    )
  }
  const tryRearm = (): boolean => {
    rearmsWithoutEvent += 1
    if (rearmsWithoutEvent <= MAX_REARMS_WITHOUT_EVENT) return true
    warn(
      `memory sync: cannot watch ${headLogPath} for local commits (the HEAD reflog kept changing while its watch was armed); local edits sync on the next stream event or restart`,
    )
    stop()
    return false
  }

  const armWaitingForCreation = (): boolean => {
    if (stopped) return false
    // Only wait for reflog creation when the repo or its .git directory exists; an invalid path
    // (such as "/nonexistent/.git") still warns immediately instead of silently watching "/".
    if (!existsSync(gitDir) && !existsSync(dirname(gitDir))) return false
    if (!tryRearm()) return false
    closeDirect()
    closeCreated()
    let created = false
    const stopCreated = watchCreated(
      headLogPath,
      () => {
        created = true
        if (stopped) return
        stopCreatedWatch = null
        armDirect(true)
      },
      (error) => {
        if (stopped) return
        cannotWatch(error)
      },
    )
    if (!created && !stopped) {
      stopCreatedWatch = stopCreated
      // After arming the creation watch, look at the state again and act on what we find.
      if (existsSync(headLogPath)) {
        closeCreated()
        armDirect(true)
      }
    }
    return true
  }

  // The direct watch cannot be relied on (arming it, reading the file under it or the watch itself
  // failed): close it, look at the state again and act on what is there, retrying once before warning.
  const recover = (error: unknown): void => {
    closeDirect()
    if (!existsSync(headLogPath)) {
      recovering = false
      if (!armWaitingForCreation() && !stopped) cannotWatch(error)
      return
    }
    if (!recovering) {
      recovering = true
      armDirect(true)
      return
    }
    recovering = false
    cannotWatch(error)
  }

  const armDirect = (appeared: boolean): void => {
    if (stopped) return
    if (!tryRearm()) return
    closeDirect()
    closeCreated()
    let before: string | undefined
    let watcher: FSWatcher
    try {
      before = reflogIdentity()
      watcher = watchFile(headLogPath, { persistent: false }, (eventType) => {
        if (stopped) return
        rearmsWithoutEvent = 0
        recovering = false
        onChange()
        if (stopped) return
        // `git reflog expire` replaces logs/HEAD atomically via rename; look at the state and
        // re-arm so later commits do not watch an unlinked inode.
        if (eventType === "rename") arm(true)
      })
    } catch (error) {
      if (!stopped) recover(error)
      return
    }
    if (stopped) {
      watcher.close()
      return
    }
    directWatcher = watcher
    watcher.on("error", (error) => {
      if (stopped || directWatcher !== watcher) return
      recover(error)
    })
    // After arming the direct watch, look at the state again: a reflog that vanished while
    // arming is awaited again instead of watching an unlinked inode.
    let armed: string | undefined
    try {
      armed = reflogIdentity()
    } catch (error) {
      recover(error)
      return
    }
    if (armed === undefined) {
      closeDirect()
      recovering = false
      if (!armWaitingForCreation() && !stopped)
        cannotWatch(new Error("the HEAD reflog disappeared while its watch was armed"))
      return
    }
    // Replaced while arming: the watch may sit on the old file.
    if (armed !== before) {
      armDirect(true)
      return
    }
    cancelWindowCheck = afterWatchWindow(() => {
      cancelWindowCheck = null
      if (stopped) return
      try {
        if (reflogIdentity() !== armed) arm(true)
      } catch (error) {
        recover(error)
      }
    })
    if (appeared) onChange()
  }

  const arm = (appeared = false): void => {
    if (stopped) return
    if (!existsSync(headLogPath) && armWaitingForCreation()) return
    armDirect(appeared)
  }

  arm()
  return stop
}
