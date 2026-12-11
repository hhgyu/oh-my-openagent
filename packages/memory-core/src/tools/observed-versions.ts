import { createHash } from "node:crypto"
import { isAbsolute, relative, sep } from "node:path"
import { readFile, realpath, stat } from "../fs/resilient"
import { validateRepositoryPath } from "../memfs/paths"
import type { PatchOperation } from "./patch-parser"
import { MemoryStaleReadError } from "./tool-errors"

/** SHA-256 of the bytes observed by the caller, or an unresolved observation. */
export type MemoryObservedVersions = ReadonlyMap<string, string>

export interface MemoryReadVersions {
  readonly expectedVersions?: MemoryObservedVersions | undefined
  readonly observedAliases?: ReadonlyMap<string, string> | undefined
}

export const UNSTABLE_MEMORY_READ_VERSION = "changed during read"

export function memoryContentVersion(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function missingPath(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")
}

export async function staleRead(path: string, observed: MemoryReadVersions): Promise<MemoryStaleReadError | undefined> {
  const versions = observed.expectedVersions
  if (!versions?.size) return
  const canonical = await realpath(path).catch((error: unknown) => {
    if (!missingPath(error)) throw error
    return undefined
  })
  const expected = versions.get(path) ?? (canonical === undefined ? undefined : versions.get(canonical))
  if (expected === undefined) return
  const observedTarget = observed.observedAliases?.get(path)
  if (canonical === undefined) return new MemoryStaleReadError(path, expected, null)
  if (observedTarget !== undefined && canonical !== observedTarget)
    return new MemoryStaleReadError(path, expected, "different target")
  const actual = await readFile(path).then(memoryContentVersion, (error: unknown) => {
    if (!missingPath(error)) throw error
    return null
  })
  if (actual !== expected) return new MemoryStaleReadError(path, expected, actual)
}

export async function requireCurrentMemoryRead(path: string, observed: MemoryReadVersions): Promise<void> {
  const conflict = await staleRead(path, observed)
  if (conflict) throw conflict
}

export async function checkPatchVersions(
  operations: readonly PatchOperation[],
  observed: MemoryReadVersions,
  resolvePath: (path: string, field: string) => { readonly absolute: string },
): Promise<void> {
  if (!observed.expectedVersions?.size) return
  const paths = new Set<string>()
  for (const operation of operations) {
    if (operation.kind === "update") {
      paths.add(resolvePath(operation.sourcePath, "Update File path").absolute)
      paths.add(resolvePath(operation.targetPath, "Move to path").absolute)
    } else {
      paths.add(
        resolvePath(operation.targetPath, operation.kind === "add" ? "Add File path" : "Delete File path").absolute,
      )
    }
  }
  for (const path of paths) await requireCurrentMemoryRead(path, observed)
}

export async function checkDeletedTreeVersions(
  root: string,
  directory: string,
  observed: MemoryReadVersions,
): Promise<void> {
  if (!observed.expectedVersions?.size) return
  const scopes = new Set([directory, await realpath(directory)])
  for (const [path, expected] of observed.expectedVersions) {
    for (const scope of scopes) {
      const name = relative(scope, path)
      if (!name || name === ".." || name.startsWith(`..${sep}`) || isAbsolute(name)) continue
      const target = validateRepositoryPath(root, relative(root, directory) + sep + name)
      const alias = observed.observedAliases?.get(path)
      if (alias !== undefined) {
        const now = await realpath(target).catch((error: unknown) => {
          if (!missingPath(error)) throw error
          return undefined
        })
        if (now !== alias) throw new MemoryStaleReadError(path, expected, now === undefined ? null : "different target")
      }
      const regular = await stat(target).catch((error: unknown) => {
        if (!missingPath(error)) throw error
        return undefined
      })
      if (!regular?.isFile()) throw new MemoryStaleReadError(path, expected, null)
      const current = memoryContentVersion(await readFile(target))
      if (current !== expected) throw new MemoryStaleReadError(path, expected, current)
      break
    }
  }
}
