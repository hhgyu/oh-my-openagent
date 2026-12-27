import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { writeFileAtomic } from "./atomic-write"

const SAVED_FILE = ".omo-isolation-saved"

export type IsolationSavedMark =
  { readonly state: "absent" } | { readonly state: "broken" } | { readonly state: "saved"; readonly result: unknown }

interface ArtifactProof {
  readonly path: string
  readonly size: number
  readonly sha256: string
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

async function proofOf(path: string): Promise<ArtifactProof> {
  const data = await readFile(path)
  return { path, size: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") }
}

/**
 * Records that the clone's work exists outside it, which is what lets a sweep remove it. Call it only
 * after every artifact is complete: the mark holds only while each one is still byte for byte the same.
 */
export async function markIsolationSaved(
  baseDir: string,
  artifacts: readonly string[],
  result?: unknown,
): Promise<void> {
  const proofs = await Promise.all(artifacts.map(proofOf))
  try {
    await writeFileAtomic(join(baseDir, SAVED_FILE), JSON.stringify({ artifacts: proofs, result }))
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

function isArtifactProof(value: unknown): value is ArtifactProof {
  return (
    typeof value === "object" &&
    value !== null &&
    "path" in value &&
    typeof value.path === "string" &&
    "size" in value &&
    typeof value.size === "number" &&
    "sha256" in value &&
    typeof value.sha256 === "string"
  )
}

async function stillMatches(proof: ArtifactProof): Promise<boolean> {
  try {
    const current = await proofOf(proof.path)
    return current.size === proof.size && current.sha256 === proof.sha256
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

export async function readIsolationSaved(baseDir: string): Promise<IsolationSavedMark> {
  let mark: unknown
  try {
    mark = JSON.parse(await readFile(join(baseDir, SAVED_FILE), "utf8"))
  } catch (error) {
    if (isMissing(error)) return { state: "absent" }
    if (error instanceof SyntaxError) return { state: "broken" }
    throw error
  }
  if (typeof mark !== "object" || mark === null || !("artifacts" in mark) || !Array.isArray(mark.artifacts))
    return { state: "broken" }
  for (const proof of mark.artifacts) {
    if (!isArtifactProof(proof) || !(await stillMatches(proof))) return { state: "broken" }
  }
  return { state: "saved", result: "result" in mark ? mark.result : undefined }
}
