import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { writeFileAtomic } from "./atomic-write"

const SAVED_FILE = ".omo-isolation-saved"

/** A patch of a capture: where it was written, and how many bytes the capture wrote there. */
export interface SavedPatch {
  readonly path: string
  readonly size: number
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

/**
 * Records that all of the clone's work exists outside it, which is the only thing that lets a sweep
 * remove a clone that ran a child. Call it only for a complete capture.
 */
export async function markIsolationSaved(
  baseDir: string,
  patches: readonly SavedPatch[],
  result?: unknown,
): Promise<void> {
  try {
    await writeFileAtomic(join(baseDir, SAVED_FILE), JSON.stringify({ patches, result }))
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

async function isStillThere(patch: unknown): Promise<boolean> {
  if (typeof patch !== "object" || patch === null || !("path" in patch) || !("size" in patch)) return false
  if (typeof patch.path !== "string") return false
  try {
    const info = await stat(patch.path)
    return info.isFile() && info.size === patch.size
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

/** The clone's mark, or null unless every patch it lists is still there at its written size. */
export async function readIsolationSaved(baseDir: string): Promise<{ readonly result: unknown } | null> {
  let mark: unknown
  try {
    mark = JSON.parse(await readFile(join(baseDir, SAVED_FILE), "utf8"))
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return null
    throw error
  }
  if (typeof mark !== "object" || mark === null || !("patches" in mark) || !Array.isArray(mark.patches)) return null
  for (const patch of mark.patches) {
    if (!(await isStillThere(patch))) return null
  }
  return { result: "result" in mark ? mark.result : undefined }
}
