import type { Stats } from "node:fs"
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { asHomeOwner } from "./as-home-owner"

const RENAME_RETRY_DELAYS_MS = [10, 25, 50] as const
const RETRIABLE_RENAME_CODES = ["EPERM", "EBUSY"] as const
/** Windows has neither flag. Without the second one, opening a pipe would wait for its other end. */
const OPEN_NO_LINK = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
/** The mode of Codex's `config.toml` and its backups: only the owner reads and writes them. */
const CODEX_CONFIG_MODE = 0o600
/** What follows the config's name in a clean-up's backup: `.backup-2026-12-01T10-11-12-345Z`. */
const BACKUP_SUFFIX = /^\.backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/

interface ConfigBackup {
  readonly path: string
  readonly content: string
}

/** The config's text, or undefined when there is none. Creates the Codex home when `create` is set. */
export function readCodexConfig(configPath: string, options: { readonly create?: boolean } = {}): string | undefined {
  return asHomeOwner(dirname(configPath), () => {
    if (options.create === true) mkdirSync(dirname(configPath), { recursive: true })
    return ignoring(["ENOENT"], () => readFileSync(configPath, "utf8"))
  })
}

/**
 * Brings `config.toml` to `content`. Unchanged content is not rewritten. The file is owner-only afterwards, and a
 * rewrite's temporary file is created that way. Backups of earlier clean-ups become owner-only too. With `backup`, that
 * text is saved under this name first, and an earlier backup of the same name is kept by failing.
 */
export function writeCodexConfig(configPath: string, content: string, backup?: ConfigBackup): void {
  asHomeOwner(dirname(configPath), () => {
    if (backup !== undefined) {
      writeFileSync(backup.path, backup.content, { mode: CODEX_CONFIG_MODE, flag: "wx" })
      keepOwnerAsRoot(backup.path, configPath)
    }
    const target = resolveSymlinkTarget(configPath)
    const existing = ignoring(["ENOENT"], () => readFileSync(target, "utf8"))
    if (existing === content) ensureOwnerOnly(target)
    // On Windows a replaced file takes its folder's permissions; a clean-up writes in place to keep the file's own.
    else if (backup !== undefined && process.platform === "win32") writeFileSync(target, content)
    else {
      try {
        writeFileAtomicSync(target, content, CODEX_CONFIG_MODE, existing === undefined ? dirname(target) : target)
      } catch (error) {
        // A file mounted by itself, as in a dev container, can be written but not replaced.
        if (!hasCode(error, ["EBUSY"])) throw error
        writeFileSync(target, content, { mode: CODEX_CONFIG_MODE })
        ensureOwnerOnly(target)
      }
    }
    const directory = dirname(configPath)
    // The config is written by now, so a folder or backup this user cannot read does not fail the update.
    for (const name of ignoring(["ENOENT", "EPERM", "EACCES"], () => readdirSync(directory)) ?? []) {
      if (!name.startsWith(basename(configPath)) || !BACKUP_SUFFIX.test(name.slice(basename(configPath).length)))
        continue
      ensureOwnerOnly(join(directory, name))
    }
  })
}

/**
 * Brings a project's own `config.toml` to `content`. It and the `backup` of its earlier text keep the project's mode, and
 * a file of another user is written in place, as replacing it would make this user its owner.
 */
export function writeProjectCodexConfig(configPath: string, content: string, backup: ConfigBackup): void {
  asHomeOwner(dirname(configPath), () => {
    const stats = statSync(configPath)
    const mode = stats.mode & 0o777
    writeFileAtomicSync(backup.path, backup.content, mode, configPath)
    const euid = process.geteuid?.()
    if (euid === undefined || (euid !== 0 && euid !== stats.uid && !isLeftover(stats))) {
      writeFileSync(configPath, content)
      return
    }
    try {
      writeFileAtomicSync(configPath, content, mode, configPath)
    } catch (error) {
      if (!hasCode(error, ["EBUSY"])) throw error
      writeFileSync(configPath, content)
    }
  })
}

/**
 * Changes the mode, and the owner of what the superuser left. Leaves a link alone, and a file whose mode this user or a
 * read-only disk cannot change. A file with another name is left alone too, as that name may be the person's own.
 */
function ensureOwnerOnly(path: string): void {
  // Windows has no such modes; there chmod would only clear the read-only attribute.
  if (process.platform === "win32") return
  let file: number | undefined
  try {
    if (!lstatSync(path).isFile()) return
    // Checked and changed through one open file: the name can stand for another file by the next call.
    file = openSync(path, OPEN_NO_LINK)
    const stats = fstatSync(file)
    if (!stats.isFile() || stats.nlink > 1) return
    if (process.geteuid?.() === 0 && stats.uid === 0) {
      const { uid, gid } = ownerToKeep(stats, path)
      fchownSync(file, uid, gid)
    }
    if ((stats.mode & 0o077) === 0) return
    try {
      fchmodSync(file, CODEX_CONFIG_MODE)
    } catch (error) {
      // An earlier run as the superuser left it. Its folder's owner can put an own copy in its place.
      if (process.geteuid?.() === 0 || !isLeftover(stats) || !hasCode(error, ["EPERM"])) throw error
      writeFileAtomicSync(path, readFileSync(file, "utf8"), CODEX_CONFIG_MODE)
    }
  } catch (error) {
    if (!hasCode(error, ["ENOENT", "EPERM", "EACCES", "ELOOP", "EROFS"])) throw error
  } finally {
    if (file !== undefined) closeSync(file)
  }
}

/**
 * As the superuser, in a folder of the superuser's own, gives `path` the owner of `like`, who could not open an
 * owner-only file of the superuser. In a person's home the file is the person's already.
 */
function keepOwnerAsRoot(path: string, like: string): void {
  if (process.geteuid?.() !== 0) return
  const { uid, gid } = ownerToKeep(statSync(like), like)
  lchownSync(path, uid, gid)
}

/** The owner of `existing`. When an earlier run as the superuser left it, the owner of its folder counts. */
function ownerToKeep(existing: Stats, path: string): Stats {
  return isLeftover(existing) ? statSync(dirname(path)) : existing
}

/** What an earlier run as the superuser left: its own file of one name, which the folder's owner could read. */
function isLeftover(stats: Stats): boolean {
  return stats.uid === 0 && stats.nlink === 1 && (stats.mode & 0o004) !== 0
}

function hasCode(error: unknown, codes: readonly string[]): boolean {
  return error instanceof Error && "code" in error && codes.includes(String(error.code))
}

function ignoring<T>(codes: readonly string[], work: () => T): T | undefined {
  try {
    return work()
  } catch (error) {
    if (hasCode(error, codes)) return undefined
    throw error
  }
}

export async function writeFileAtomic(targetPath: string, data: string): Promise<void> {
  writeFileAtomicSync(targetPath, data)
}

function writeFileAtomicSync(targetPath: string, data: string, mode?: number, ownedLike?: string): void {
  const writeTarget = resolveSymlinkTarget(targetPath)
  const temporaryPath = join(dirname(writeTarget), `.tmp-${basename(writeTarget)}-${process.pid}-${Date.now()}`)
  writeFileSync(temporaryPath, data, { mode, flag: "wx" })
  try {
    if (mode !== undefined) chmodSync(temporaryPath, mode)
    if (ownedLike !== undefined) keepOwnerAsRoot(temporaryPath, ownedLike)
    renameWithRetry(temporaryPath, writeTarget)
  } catch (error) {
    ignoring(["ENOENT", "EACCES", "EPERM", "EBUSY"], () => unlinkSync(temporaryPath))
    throw error
  }
}

function resolveSymlinkTarget(targetPath: string): string {
  const stats = ignoring(["ENOENT", "ENOTDIR"], () => lstatSync(targetPath))
  if (stats === undefined || !stats.isSymbolicLink()) return targetPath
  const real = ignoring(["ENOENT"], () => realpathSync(targetPath))
  if (real !== undefined) return real
  const linkValue = readlinkSync(targetPath)
  return isAbsolute(linkValue) ? linkValue : resolve(dirname(targetPath), linkValue)
}

// Windows refuses to replace a file another process has open for a moment. The wait is synchronous for asHomeOwner.
export function renameWithRetry(fromPath: string, toPath: string): void {
  for (const delayMs of RENAME_RETRY_DELAYS_MS) {
    try {
      return renameSync(fromPath, toPath)
    } catch (error) {
      if (!hasCode(error, RETRIABLE_RENAME_CODES)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)
    }
  }
  renameSync(fromPath, toPath)
}
