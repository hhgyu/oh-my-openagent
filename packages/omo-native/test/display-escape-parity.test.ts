import { expect, test } from "bun:test"

import { escapeForDisplay as utilsEscape } from "@oh-my-opencode/utils/escape-for-display"
import { escapeForDisplay as nativeEscape } from "../bin/lib/display-escape.js"

const LAST_CODE_POINT = 0x10ffff
const CHUNK = 0x1000

function chunkText(from: number): string {
  const parts: string[] = []
  for (let code = from; code < Math.min(from + CHUNK, LAST_CODE_POINT + 1); code++)
    parts.push(String.fromCodePoint(code))
  return parts.join("|")
}

test("#given every code point #when omo-native and utils escape it #then the outputs are identical", () => {
  const differing: string[] = []
  for (let from = 0; from <= LAST_CODE_POINT; from += CHUNK) {
    const text = chunkText(from)
    if (nativeEscape(text) !== utilsEscape(text)) differing.push(from.toString(16))
  }
  expect(differing).toEqual([])
  expect(nativeEscape("a\u001b\nb")).toBe(String.raw`a\u001b\u000ab`)
})
