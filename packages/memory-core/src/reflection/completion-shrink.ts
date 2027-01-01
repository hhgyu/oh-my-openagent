import { parseCatFileBatch } from "../git/repo-tree"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"

type Git = (
  argv: readonly string[],
  stdin?: string,
) => Promise<{ readonly stdout: string; readonly stdoutBytes?: Buffer }>

/** Letters and digits a note has to lose before the loss counts as substantial. */
const SUBSTANTIAL_LOSS = 300
const REGULAR_FILE = /^100/
const NO_BLOB = /^0+$/

interface ChangedNote {
  readonly path: string
  /** Absent when the note is new. */
  readonly before?: readonly string[]
  /** Empty when the path no longer holds a regular file; absent when the run deleted it. */
  readonly after?: readonly string[]
}

/**
 * Existing notes a reflection cut down, with the reason: most of the old text, and a substantial amount of it, stands
 * neither in the new version nor in another note the run changed. A deleted note is not listed; the run said so.
 * Text that moved into a note which is itself listed has nowhere to stand, so the list grows until it is stable.
 * `git` throws when a command fails, and a note that cannot be read throws too: it never counts as empty.
 */
export async function findShrunkNotes(git: Git, baseSha: string, tipSha: string): Promise<Map<string, string>> {
  const notes = await changedNotes(git, baseSha, tipSha)
  const added = new Map<string, ReadonlySet<string>>()
  for (const { path, before = [], after = [] } of notes) {
    const old = new Set(before)
    added.set(path, new Set(after.filter((line) => !old.has(line))))
  }
  const oldLines = new Set(notes.flatMap(({ before = [] }) => before))
  const shrunk = new Map<string, string>()
  for (;;) {
    const known = shrunk.size
    for (const { path, before, after } of notes) {
      if (before === undefined || after === undefined || shrunk.has(path)) continue
      const movedTo = [...added].filter(([other]) => other !== path && !shrunk.has(other)).map(([, lines]) => lines)
      const { lost, total } = measureLoss(before, after, {
        moved: (line) => movedTo.some((lines) => lines.has(line)),
        old: (line) => oldLines.has(line),
      })
      if (lost >= SUBSTANTIAL_LOSS && lost * 2 > total) {
        shrunk.set(path, `the change would remove most of the note (${lost} of ${total} letters and digits)`)
      }
    }
    if (shrunk.size === known) return shrunk
  }
}

async function changedNotes(git: Git, baseSha: string, tipSha: string): Promise<ChangedNote[]> {
  const { stdout } = await git(["diff", "--raw", "--no-abbrev", "--no-renames", "-z", `${baseSha}..${tipSha}`, "--"])
  const fields = stdout.split("\0")
  const changes: { path: string; oldId?: string; newId?: string; deleted: boolean }[] = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [record = "", path = ""] = fields.slice(index, index + 2)
    if (!path.endsWith(".md")) continue
    const [oldMode = "", newMode = "", oldId = "", newId = ""] = record.slice(1).split(" ")
    changes.push({
      path,
      ...(REGULAR_FILE.test(oldMode) ? { oldId } : {}),
      ...(REGULAR_FILE.test(newMode) ? { newId } : {}),
      deleted: NO_BLOB.test(newId),
    })
  }
  const ids = [...new Set(changes.flatMap(({ oldId, newId }) => [oldId, newId]).filter((id) => id !== undefined))]
  if (ids.length === 0) return []
  const batch = await git(["cat-file", "--batch"], `${ids.join("\n")}\n`)
  const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
  const read = (id: string): string[] => {
    const content = blobs.get(id)
    if (content === undefined) throw new Error(`Cannot read memory blob ${id}`)
    return comparableLines(content)
  }
  return changes.map(({ path, oldId, newId, deleted }) => ({
    path,
    ...(oldId === undefined ? {} : { before: read(oldId) }),
    ...(deleted ? {} : { after: newId === undefined ? [] : read(newId) }),
  }))
}

/** The body's lines without indentation, list signs and runs of whitespace, so a re-indented line is the same line. */
function comparableLines(content: string): string[] {
  const text = content.replace(/\r\n?/g, "\n")
  return (FRONTMATTER_RE.exec(text)?.[2] ?? text)
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^(?:[-*+>]|#{1,6}|\d+[.)])\s+/, "")
        .replace(/\s+/g, " "),
    )
    .filter(Boolean)
}

const words = (lines: readonly string[]): string[] => lines.flatMap((line) => line.match(/[\p{L}\p{N}]+/gu) ?? [])
const size = (word: string): number => [...word].length

/**
 * Lines that stand nowhere are compared word by word with what the run wrote into the note, so a reworded line keeps
 * its words. A line that stood in some note before the run is not its wording.
 */
function measureLoss(
  before: readonly string[],
  after: readonly string[],
  is: { readonly moved: (line: string) => boolean; readonly old: (line: string) => boolean },
): { lost: number; total: number } {
  const kept = new Set(after)
  const available = new Map<string, number>()
  for (const word of words(after.filter((line) => !is.old(line)))) available.set(word, (available.get(word) ?? 0) + 1)
  let lost = 0
  for (const word of words(before.filter((line) => !kept.has(line) && !is.moved(line)))) {
    const copies = available.get(word) ?? 0
    if (copies > 0) available.set(word, copies - 1)
    else lost += size(word)
  }
  return { lost, total: words(before).reduce((sum, word) => sum + size(word), 0) }
}
