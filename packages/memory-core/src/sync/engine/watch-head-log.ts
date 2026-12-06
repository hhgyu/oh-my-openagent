import { join } from "node:path"
import { watch } from "../../fs/resilient"

type FSWatcher = ReturnType<typeof watch>
type WatchFile = (path: string, options: { readonly persistent: boolean }, listener: () => void) => FSWatcher

export function watchHeadLog(
  gitDir: string,
  onChange: () => void,
  warn: (message: string) => void,
  watchFile: WatchFile = watch,
): () => void {
  const path = join(gitDir, "logs", "HEAD")
  let watcher: FSWatcher
  try {
    watcher = watchFile(path, { persistent: false }, onChange)
  } catch (error) {
    warn(
      `memory sync: cannot watch ${path} for local commits (${String(error)}); local edits sync on the next stream event or restart`,
    )
    return () => undefined
  }
  watcher.on("error", (error) => warn(`memory sync: the HEAD reflog watch stopped (${String(error)})`))
  return () => watcher.close()
}
