import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { chmod, copyFile, lstat, rm, symlink, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { renameWithRetry } from "./codex-config-atomic-write"

// Replaces an existing entry in two steps: the new bytes or link are staged under a temporary name in the same
// directory, then renamed over the old entry. A failure while staging (ENOSPC, EACCES) leaves the old entry intact
// instead of deleting it first, and a reader never sees the path missing. The installer may run as the superuser in a
// folder a person can write, so the temporary name cannot be guessed and every stage creates it exclusively.
async function replaceEntry(targetPath: string, stage: (temporaryPath: string) => Promise<void>): Promise<void> {
  const temporaryPath = join(dirname(targetPath), `.${basename(targetPath)}.omo-${randomUUID()}`)
  const discard = () => rm(temporaryPath, { force: true }).catch(() => undefined)
  try {
    await stage(temporaryPath)
  } catch (error) {
    // A name that is already taken is someone else's entry.
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) await discard()
    throw error
  }
  try {
    await renameOver(temporaryPath, targetPath)
  } catch (error) {
    await discard()
    throw error
  }
}

async function renameOver(temporaryPath: string, targetPath: string): Promise<void> {
  try {
    renameWithRetry(temporaryPath, targetPath)
  } catch (error) {
    // Windows deletes a read-only file but does not rename over it.
    if (process.platform !== "win32") throw error
    const target = await lstat(targetPath)
    if (!target.isFile() || (target.mode & 0o200) !== 0) throw error
    await chmod(targetPath, 0o666)
    try {
      renameWithRetry(temporaryPath, targetPath)
    } catch (secondError) {
      await chmod(targetPath, target.mode)
      throw secondError
    }
  }
}

export function replaceFileWithCopy(targetPath: string, sourcePath: string): Promise<void> {
  return replaceEntry(targetPath, (temporaryPath) => copyFile(sourcePath, temporaryPath, constants.COPYFILE_EXCL))
}

export function replaceFileWithContent(targetPath: string, content: string, mode?: number): Promise<void> {
  return replaceEntry(targetPath, async (temporaryPath) => {
    await writeFile(temporaryPath, content, { flag: "wx" })
    if (mode !== undefined) await chmod(temporaryPath, mode)
  })
}

export function replaceWithSymlink(targetPath: string, linkTarget: string): Promise<void> {
  return replaceEntry(targetPath, (temporaryPath) => symlink(linkTarget, temporaryPath))
}
