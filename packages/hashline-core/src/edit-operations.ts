import { dedupeEdits } from "./edit-deduplication"
import { collectLineRefs, detectOverlappingRanges, getEditLineNumber } from "./edit-ordering"
import type { HashlineEdit } from "./types"
import {
  applyAppend,
  applyInsertAfter,
  applyInsertBefore,
  applyPrepend,
  applyReplaceLines,
  applySetLine,
} from "./edit-operation-primitives"
import { parseLineRef, validateLineRefs } from "./validation"

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** The lines as they were read, without those an edit replaces: only a surviving line can be echoed by a replacement. */
function linesNoEditReplaces(lines: string[], edits: HashlineEdit[]): (string | undefined)[] {
  const surviving: (string | undefined)[] = [...lines]
  for (const edit of edits) {
    if (edit.op !== "replace") continue
    surviving.fill(undefined, parseLineRef(edit.pos).line - 1, parseLineRef(edit.end ?? edit.pos).line)
  }
  return surviving
}

export interface HashlineApplyReport {
  content: string
  noopEdits: number
  deduplicatedEdits: number
}

export function applyHashlineEditsWithReport(content: string, edits: HashlineEdit[]): HashlineApplyReport {
  if (edits.length === 0) {
    return {
      content,
      noopEdits: 0,
      deduplicatedEdits: 0,
    }
  }

  const dedupeResult = dedupeEdits(edits)
  const EDIT_PRECEDENCE: Record<string, number> = { replace: 0, append: 1, prepend: 2 }
  const sortedEdits = [...dedupeResult.edits].sort((a, b) => {
    const lineA = getEditLineNumber(a)
    const lineB = getEditLineNumber(b)
    if (lineB !== lineA) return lineB - lineA
    return (EDIT_PRECEDENCE[a.op] ?? 3) - (EDIT_PRECEDENCE[b.op] ?? 3)
  })

  let noopEdits = 0

  let lines = content.length === 0 ? [] : content.split("\n")
  const replacedLines = new Set<number>()
  // Keyed by the last line of a replacement: how far it moved what is appended there.
  const lineDeltas = new Map<number, number>()

  const refs = collectLineRefs(sortedEdits)
  validateLineRefs(lines, refs)

  const overlapError = detectOverlappingRanges(dedupeResult.edits)
  if (overlapError) throw new Error(overlapError)

  const neighbours = linesNoEditReplaces(lines, sortedEdits)

  for (const edit of sortedEdits) {
    switch (edit.op) {
      case "replace": {
        const next = edit.end
          ? applyReplaceLines(lines, edit.pos, edit.end, edit.lines, { skipValidation: true, neighbours })
          : applySetLine(lines, edit.pos, edit.lines, { skipValidation: true })
        if (arraysEqual(next, lines)) {
          noopEdits += 1
          break
        }
        const end = getEditLineNumber(edit)
        for (let line = parseLineRef(edit.pos).line; line <= end; line += 1) replacedLines.add(line)
        lineDeltas.set(end, next.length - lines.length)
        lines = next
        break
      }
      case "append": {
        const next = edit.pos
          ? applyInsertAfter(lines, edit.pos, edit.lines, {
              skipValidation: true,
              anchorReplaced: replacedLines.has(getEditLineNumber(edit)),
              lineDelta: lineDeltas.get(getEditLineNumber(edit)),
            })
          : applyAppend(lines, edit.lines)
        if (arraysEqual(next, lines)) {
          noopEdits += 1
          break
        }
        lines = next
        break
      }
      case "prepend": {
        const next = edit.pos
          ? applyInsertBefore(lines, edit.pos, edit.lines, {
              skipValidation: true,
              anchorReplaced: replacedLines.has(getEditLineNumber(edit)),
            })
          : applyPrepend(lines, edit.lines)
        if (arraysEqual(next, lines)) {
          noopEdits += 1
          break
        }
        lines = next
        break
      }
    }
  }

  return {
    content: lines.join("\n"),
    noopEdits,
    deduplicatedEdits: dedupeResult.deduplicatedEdits,
  }
}

export function applyHashlineEdits(content: string, edits: HashlineEdit[]): string {
  return applyHashlineEditsWithReport(content, edits).content
}
