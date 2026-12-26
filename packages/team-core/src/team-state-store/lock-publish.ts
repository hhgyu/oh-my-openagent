import { randomUUID } from "node:crypto"
import { access, link, open, readFile, stat, unlink } from "node:fs/promises"
import { dirname } from "node:path"

import {
  errorCode,
  forgetLockRecord,
  isPathAbsenceError,
  markLockRecordReleased,
  markLockRecordHeld,
} from "./lock-record"

type LockOpenErrorDeps = {
  readonly access?: typeof access
  readonly platform?: NodeJS.Platform
}

export type LockPublishDeps = LockOpenErrorDeps & {
  readonly beforeRecordWrite?: () => Promise<void>
  readonly link?: typeof link
  readonly unlink?: typeof unlink
  readonly open?: typeof open
  readonly readFile?: (path: string, encoding: "utf8") => Promise<string>
  readonly stat?: (path: string, options: { readonly bigint: true }) => Promise<{ readonly ino: bigint }>
}

async function pathMayExist(path: string, deps: LockOpenErrorDeps = {}): Promise<boolean> {
  const accessPath = deps.access ?? access
  try {
    await accessPath(path)
    return true
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return !isPathAbsenceError(error)
  }
}

export async function assertRetryableLockOpenError(
  lockPath: string,
  error: unknown,
  deps?: LockOpenErrorDeps,
): Promise<void> {
  const code = errorCode(error)
  if (code === "EEXIST") return
  if (code === "EPERM") {
    if (await pathMayExist(lockPath, deps)) return
    if ((deps?.platform ?? process.platform) === "win32" && (await pathMayExist(dirname(lockPath), deps))) return
  }
  throw error
}

async function readLockContent(path: string, deps: LockPublishDeps): Promise<string | undefined> {
  try {
    return await (deps.readFile ?? readFile)(path, "utf8")
  } catch (error) {
    if (isPathAbsenceError(error)) return undefined
    throw error
  }
}

const NO_HARD_LINK_CODES: ReadonlySet<string | null> = new Set(["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"])

/**
 * Publishes a complete record atomically. The temp file is in the lock directory, so the hard
 * link either exposes the entire record or leaves no lock path for contenders to observe.
 *
 * No fsync: contenders read the record through the shared page cache, so durability adds
 * nothing to exclusion, and FlushFileBuffers under Windows disk load cost seconds per acquire
 * (#9030). A record torn by an OS crash is reclaimed by age (see isLockRecordStale).
 *
 * exFAT and some network mounts have no hard links. The lock is created exclusively there, and a
 * contender that reads it before the record is complete treats it as torn and waits.
 */
export async function publishLockRecord(
  lockPath: string,
  record: string,
  deps: LockPublishDeps = {},
): Promise<boolean> {
  markLockRecordHeld(record)
  const tempPath = lockPath + ".tmp." + randomUUID()
  const openFile = deps.open ?? open
  const linkFile = deps.link ?? link
  const unlinkFile = deps.unlink ?? unlink

  /** Whether `path` is still the file this call created, and not one another holder has put there since. */
  async function isCreatedFile(path: string, created: bigint | undefined): Promise<boolean> {
    try {
      return (await (deps.stat ?? stat)(path, { bigint: true })).ino === created
    } catch (error) {
      if (isPathAbsenceError(error)) return false
      throw error
    }
  }

  async function writeNewFile(path: string): Promise<bigint | false> {
    let fileHandle: Awaited<ReturnType<typeof open>>
    try {
      fileHandle = await openFile(path, "wx")
    } catch (error) {
      await assertRetryableLockOpenError(lockPath, error, deps)
      return false
    }
    let created: bigint | undefined
    try {
      created = (await fileHandle.stat({ bigint: true })).ino
      await deps.beforeRecordWrite?.()
      await fileHandle.writeFile(record)
      await fileHandle.close()
      return created
    } catch (error) {
      await fileHandle.close().catch(() => undefined)
      if (await isCreatedFile(path, created).catch(() => false)) await unlinkFile(path).catch(() => undefined)
      throw error
    }
  }

  async function publish(): Promise<boolean> {
    if ((await writeNewFile(tempPath)) === false) return false
    try {
      await linkFile(tempPath, lockPath)
      return true
    } catch (error) {
      if (NO_HARD_LINK_CODES.has(errorCode(error)) && !(await pathMayExist(lockPath, deps))) {
        // A write that stalls past the torn-record grace can lose the path to a contender that reclaimed it.
        const created = await writeNewFile(lockPath)
        if (created === false) return false
        try {
          return (await readLockContent(lockPath, deps)) === record
        } catch {
          // Unreadable is not lost: the record was written, so only another file at the path proves a takeover.
          return await isCreatedFile(lockPath, created).catch(() => true)
        }
      }
      if (errorCode(error) === "EEXIST" || (await pathMayExist(lockPath, deps))) return false
      throw error
    } finally {
      await unlinkFile(tempPath).catch(() => undefined)
    }
  }

  try {
    const isPublished = await publish()
    if (!isPublished) forgetLockRecord(record)
    return isPublished
  } catch (error) {
    // The file may still be there. The marker lets this live process recognize it as abandoned.
    markLockRecordReleased(record)
    throw error
  }
}
