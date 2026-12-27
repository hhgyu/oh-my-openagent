// A batch whose apply keeps failing stays pending with no terminal and no ledger failure, so the last
// error is left beside its run for `/facts` to show.

import { join } from "node:path"

import { readFile, readdir, writeFile } from "../fs/resilient"

const STALL_FILE = "stalled.json"
const TERMINAL_FILES = ["final.json", "abandoned.json"]

export interface FactsStalls {
  readonly count: number
  /** The most recently noted one. */
  readonly lastError: string
}

export async function noteFactsStall(runDir: string, error: string): Promise<void> {
  await writeFile(join(runDir, STALL_FILE), `${JSON.stringify({ error, at: new Date().toISOString() })}\n`, "utf8")
}

export async function readFactsStalls(factsDir: string): Promise<FactsStalls | undefined> {
  const notes: { readonly error: string; readonly at: string }[] = []
  // Extractor runs and reviewed-selection envelopes.
  for (const root of ["runs", "applied"]) {
    for (const name of await readdir(join(factsDir, root)).catch(() => [])) {
      const runDir = join(factsDir, root, name)
      const files: string[] = await readdir(runDir).catch(() => [])
      if (!files.includes(STALL_FILE) || TERMINAL_FILES.some((file) => files.includes(file))) continue
      const note = parseNote(await readFile(join(runDir, STALL_FILE), "utf8").catch(() => ""))
      if (note !== undefined) notes.push(note)
    }
  }
  const [newest] = notes.sort((left, right) => right.at.localeCompare(left.at))
  return newest === undefined ? undefined : { count: notes.length, lastError: newest.error }
}

function parseNote(raw: string): { readonly error: string; readonly at: string } | undefined {
  try {
    const note: unknown = JSON.parse(raw)
    if (typeof note !== "object" || note === null || !("error" in note) || !("at" in note)) return undefined
    return typeof note.error === "string" && typeof note.at === "string"
      ? { error: note.error, at: note.at }
      : undefined
  } catch (error) {
    // A half-written note is rewritten by the next failing pass.
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}
