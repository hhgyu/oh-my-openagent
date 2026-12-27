import { readdir, readFile, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { isBackendKind, type IsolationBackend } from "./backend"
import { hasNeverRunAChild, readOwnerLiveness, type OwnerProbe } from "./owner"
import { processOwnerProbe } from "./process-identity"
import { exists } from "./git/command"
import { readIsolationSaved } from "./saved-mark"

async function removeSandbox(path: string, backends: readonly IsolationBackend[] | undefined): Promise<string | null> {
  const record: unknown = JSON.parse(await readFile(join(path, ".omo-isolation-backend.json"), "utf8"))
  if (typeof record !== "object" || record === null || !("backend" in record) || !isBackendKind(record.backend))
    return "invalid backend marker"
  const backend = backends?.find((entry) => entry.kind === record.backend)
  if (!backend) return `No implementation for ${record.backend}`
  await backend.stop(join(path, "m"))
  await rm(path, { recursive: true, force: true })
  return null
}

/** The clone at `baseDir` and every copy of it that was renamed aside. */
export async function findIsolationCopies(baseDir: string): Promise<string[]> {
  if (!(await exists(dirname(baseDir)))) return []
  const name = basename(baseDir)
  return (await readdir(dirname(baseDir)))
    .filter((entry) => entry === name || entry.startsWith(`${name}.retained-`))
    .map((entry) => join(dirname(baseDir), entry))
}

/** A mark on disk decides; without one, only the caller's own record can prove the work saved. */
async function isCopySaved(path: string, savedByCaller: boolean): Promise<boolean> {
  const mark = await readIsolationSaved(path)
  return mark.state === "saved" || (mark.state === "absent" && savedByCaller)
}

/** Whether any copy of the clone on disk still holds work that nothing proves exists elsewhere. */
export async function hasUnsavedIsolationCopy(baseDir: string, savedByCaller: boolean): Promise<boolean> {
  for (const path of await findIsolationCopies(baseDir)) {
    if (!(await isCopySaved(path, savedByCaller))) return true
  }
  return false
}

/** Removes every copy of a clone, saved or not. Only for a record that is being deleted. */
export async function removeIsolation(baseDir: string, backends: readonly IsolationBackend[]): Promise<void> {
  for (const path of await findIsolationCopies(baseDir)) {
    const problem = await removeSandbox(path, backends)
    if (problem !== null) throw new Error(`${problem}: ${path}`)
  }
}

export interface SweepOptions {
  readonly backends?: readonly IsolationBackend[]
  readonly probe?: OwnerProbe
  readonly now?: number
  /** Clones the caller's own records prove saved, beside the ones marked so on disk. */
  readonly saved?: ReadonlySet<string>
}
export interface SweepResult {
  readonly reclaimed: string[]
  readonly kept: string[]
  readonly skipped: { path: string; reason: string }[]
}

export async function sweepStaleIsolations(
  rootDirs: readonly string[],
  options: SweepOptions = {},
): Promise<SweepResult> {
  const result: SweepResult = { reclaimed: [], kept: [], skipped: [] }
  for (const root of new Set(rootDirs)) {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue
      result.skipped.push({ path: root, reason: error instanceof Error ? error.message : String(error) })
      continue
    }
    for (const entry of entries) {
      if (!/^t[0-9a-f]{10}(?:\.creating-\d+|\.retained-[\w-]+)?$/.test(entry.name)) continue
      const path = join(root, entry.name)
      if (!entry.isDirectory()) {
        result.skipped.push({ path, reason: "not a directory" })
        continue
      }
      try {
        const liveness = await readOwnerLiveness(path, options.probe ?? processOwnerProbe, options.now)
        if (liveness !== "dead" && liveness !== "reclaimable") {
          result.kept.push(path)
          continue
        }
        // Clones of every project share this folder, so only proof of saved work removes one.
        // A half-created clone never ran a child, and neither did one still marked so by its owner file.
        const neverRan = entry.name.includes(".creating-") || (await hasNeverRunAChild(path))
        if (!neverRan && !(await isCopySaved(path, options.saved?.has(path) === true))) {
          result.kept.push(path)
          continue
        }
        const problem = await removeSandbox(path, options.backends)
        if (problem !== null) {
          result.skipped.push({ path, reason: problem })
          continue
        }
        result.reclaimed.push(path)
      } catch (error) {
        result.skipped.push({ path, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  return result
}
