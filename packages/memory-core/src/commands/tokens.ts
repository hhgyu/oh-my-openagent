// bytes/4 estimate of what the `system/` notes put into the prompt. Every size of the always-loaded memory
// (advisory, pressure trigger, dream target, doctor, `/memfs tokens`) comes from here.

import { join } from "node:path"

import { parseSystemNote, systemNotePromptText } from "../compile/system-note"
import { readdir, readFile } from "../fs/resilient"
import type { GitTreeBlobEntry } from "../git/repo-types"

export interface SystemTokenFileEstimate {
  readonly path: string
  readonly bytes: number
  readonly tokens: number
}

export interface SystemTokenEstimate {
  readonly totalBytes: number
  readonly totalTokens: number
  /** Sorted by tokens descending, then path ascending. */
  readonly files: readonly SystemTokenFileEstimate[]
  /** When the next note expires. Until then the same commit has this size; set, it must not be stored by commit. */
  readonly nextExpiryAtMs?: number
}

export interface CommittedNotesReader {
  lsTreeBlobs(revision?: string): Promise<readonly GitTreeBlobEntry[]>
  readBlobs(oids: readonly string[]): Promise<ReadonlyMap<string, string>>
}

interface NoteContent {
  readonly path: string
  readonly content: string
}

function isSystemMarkdown(path: string): boolean {
  return path.startsWith("system/") && path.endsWith(".md")
}

function measureNotes(notes: readonly NoteContent[], asOfMs: number): SystemTokenEstimate {
  let nextExpiryAtMs: number | undefined
  const files = notes.map(({ path, content }) => {
    const note = parseSystemNote(path, content)
    const expiresAtMs = note?.expiresAtMs
    if (expiresAtMs !== undefined && expiresAtMs > asOfMs) {
      nextExpiryAtMs = Math.min(expiresAtMs, nextExpiryAtMs ?? expiresAtMs)
    }
    const bytes = Buffer.byteLength(systemNotePromptText(note, asOfMs), "utf8")
    return { path, bytes, tokens: Math.ceil(bytes / 4) }
  })
  files.sort((left, right) => right.tokens - left.tokens || left.path.localeCompare(right.path))
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0)
  const totalTokens = files.reduce((sum, file) => sum + file.tokens, 0)
  return { totalBytes, totalTokens, files, ...(nextExpiryAtMs === undefined ? {} : { nextExpiryAtMs }) }
}

async function listMarkdownFiles(dir: string, prefix: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(dir, prefix), { withFileTypes: true })
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
  const files: string[] = []
  for (const entry of entries) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...(await listMarkdownFiles(dir, relative)))
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(relative)
    }
  }
  return files
}

/** The working tree's `system/` notes. */
export async function estimateSystemTokens(repoDir: string, asOfMs = Date.now()): Promise<SystemTokenEstimate> {
  const paths = await listMarkdownFiles(repoDir, "system")
  const notes: NoteContent[] = []
  for (const path of paths) notes.push({ path, content: await readFile(join(repoDir, path), "utf8") })
  return measureNotes(notes, asOfMs)
}

/** The `system/` notes of one commit, from one tree listing and one batch read. */
export async function estimateCommittedSystemTokens(
  repo: CommittedNotesReader,
  revision: string,
  asOfMs = Date.now(),
): Promise<SystemTokenEstimate> {
  const entries = (await repo.lsTreeBlobs(revision)).filter((entry) => isSystemMarkdown(entry.path))
  if (entries.length === 0) return measureNotes([], asOfMs)
  const blobs = await repo.readBlobs(entries.map((entry) => entry.oid))
  const notes = entries.map(({ path, oid }) => {
    const content = blobs.get(oid)
    if (content === undefined) throw new Error(`system memory size unknown: git could not read ${path}`)
    return { path, content }
  })
  return measureNotes(notes, asOfMs)
}
