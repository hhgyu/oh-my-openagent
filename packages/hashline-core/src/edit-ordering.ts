import { parseLineRef } from "./validation"
import type { HashlineEdit } from "./types"

export function getEditLineNumber(edit: HashlineEdit): number {
  switch (edit.op) {
    case "replace":
      return parseLineRef(edit.end ?? edit.pos).line
    case "append":
      return edit.pos ? parseLineRef(edit.pos).line : Number.NEGATIVE_INFINITY
    case "prepend":
      return edit.pos ? parseLineRef(edit.pos).line : Number.NEGATIVE_INFINITY
    default:
      return Number.POSITIVE_INFINITY
  }
}

export function collectLineRefs(edits: HashlineEdit[]): string[] {
  return edits.flatMap((edit) => {
    switch (edit.op) {
      case "replace":
        return edit.end ? [edit.pos, edit.end] : [edit.pos]
      case "append":
      case "prepend":
        return edit.pos ? [edit.pos] : []
      default:
        return []
    }
  })
}

export function detectOverlappingRanges(edits: HashlineEdit[]): string | null {
  const ranges: { start: number; end: number; idx: number }[] = []
  const inserts: { op: "append" | "prepend"; line: number; idx: number }[] = []
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]
    if (edit.op === "replace") {
      ranges.push({ start: parseLineRef(edit.pos).line, end: parseLineRef(edit.end ?? edit.pos).line, idx: i })
    } else if (edit.pos) {
      inserts.push({ op: edit.op, line: parseLineRef(edit.pos).line, idx: i })
    }
  }

  ranges.sort((a, b) => a.start - b.start || a.end - b.end)
  for (let i = 1; i < ranges.length; i++) {
    const prev = ranges[i - 1]
    const curr = ranges[i]
    if (curr.start <= prev.end) {
      return (
        `Overlapping range edits detected: ` +
        `edit ${prev.idx + 1} (${describeLines(prev)}) overlaps with ` +
        `edit ${curr.idx + 1} (${describeLines(curr)}). ` +
        `Replace each line in only one edit.`
      )
    }
  }

  for (const insert of inserts) {
    const lineBefore = insert.op === "append" ? insert.line : insert.line - 1
    const range = ranges.find(({ start, end }) => start <= lineBefore && lineBefore < end)
    if (range) {
      return (
        `Overlapping range edits detected: ` +
        `edit ${insert.idx + 1} (${insert.op} at line ${insert.line}) inserts inside ` +
        `edit ${range.idx + 1} (${describeLines(range)}). ` +
        `Put the inserted lines into that replace, or insert directly before or after its range.`
      )
    }
  }
  return null
}

function describeLines({ start, end }: { start: number; end: number }): string {
  return start === end ? `line ${start}` : `lines ${start}-${end}`
}
