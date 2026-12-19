import { execFileSync } from "node:child_process"
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs"
import { dirname, resolve } from "node:path"

const PRIVATE_DIRECTORY_MODE = 0o700

/**
 * Creates `directory` and its missing parents, and makes `directory` itself 0700 whatever the umask (omo#12194). The
 * task store index lives at `<agentDir>/rpc/task-stores.json`, and its lock is the first writer of `<agentDir>/rpc` on
 * a fresh agent dir; senpi's RPC host takes that directory as part of its key root and refuses it once group or others
 * can write it, so a plain `mkdir -p` under umask 0002 kept the task daemon from starting.
 *
 * Only the leaf is re-moded, and only when this call created it. Created ancestors (for example a shared
 * `task.state_dir` root) keep the umask mode so other users are not locked out of them. An existing directory keeps its
 * mode, so a loose directory this process did not make is still refused by the key-root check with its `chmod go-w`
 * hint; one another process creates first (EEXIST) is not ours either. The missing parents come from an `lstat` walk
 * that stops at the filesystem root, not from comparing paths with a recursive `mkdir`'s report, which need not spell
 * the path the same way on Windows. Darwin creates the leaf under a child-only umask without a later chmod.
 * Where chmod is needed, it goes through a no-follow directory descriptor whose identity must
 * match the `lstat` of the directory just created, so a concurrent swap for a symlink never redirects the chmod.
 * Linux requires procfs at /proc/self/fd when the umask removes owner read permission from the new directory.
 */
export function ensurePrivateDirectory(directory: string): void {
  const leaf = resolve(directory)
  for (const missing of missingDirectories(leaf)) {
    const isLeaf = missing === leaf
    // Darwin denies even O_EVTONLY when the owner lacks read permission. Set the
    // creation mask in a child so no other thread sees it and no chmod by path is needed.
    if (isLeaf && process.platform === "darwin") {
      try {
        execFileSync("/bin/sh", ["-c", 'umask 077 && exec /bin/mkdir "$1"', "mkdir", missing], { stdio: "pipe" })
      } catch (error) {
        if (!lstatSync(missing, { throwIfNoEntry: false })) throw error
      }
      continue
    }
    try {
      mkdirSync(missing, isLeaf ? { mode: PRIVATE_DIRECTORY_MODE } : undefined)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue
      throw error
    }
    if (isLeaf) restrictCreatedDirectory(missing)
  }
}

// Windows ignores POSIX modes and cannot open a directory descriptor, so there is nothing to restrict there.
function restrictCreatedDirectory(path: string): void {
  if (process.platform === "win32") return
  const created = lstatSync(path)
  // O_PATH on Linux pins the inode without requesting read access.
  const pathOnly = process.platform === "linux" && !(created.mode & 0o400)
  const access = pathOnly ? 0o10000000 : constants.O_RDONLY
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | access)
  try {
    const opened = fstatSync(fd)
    if (!created.isDirectory() || opened.dev !== created.dev || opened.ino !== created.ino) {
      throw new Error(`Refusing to restrict ${path}: it changed after it was created`)
    }
    if (pathOnly) {
      try {
        chmodSync(`/proc/self/fd/${fd}`, PRIVATE_DIRECTORY_MODE)
      } catch (cause) {
        throw new Error("Restoring owner read permission on Linux requires accessible procfs at /proc/self/fd", {
          cause,
        })
      }
    } else fchmodSync(fd, PRIVATE_DIRECTORY_MODE)
  } finally {
    closeSync(fd)
  }
}

function missingDirectories(directory: string): string[] {
  const missing: string[] = []
  for (let current = directory; lstatSync(current, { throwIfNoEntry: false }) === undefined;) {
    missing.unshift(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return missing
}
