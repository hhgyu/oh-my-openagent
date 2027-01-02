import { describe, expect, it } from "vitest"
import { parseAxNode, parseAxSnapshot } from "../src/validate"

const snapshot = { text: "window", nodeCount: 1, truncated: false }
const node = { ref: "e1", role: "button", nativeRole: "AXButton", enabled: true, focused: false, childCount: 0 }

const OPTIONAL_BOOLEANS = [
  ["complete", (value: unknown) => parseAxSnapshot({ ...snapshot, complete: value })?.complete, null],
  ["subtreeTruncated", (value: unknown) => parseAxNode({ ...node, subtreeTruncated: value })?.subtreeTruncated, false],
  ["secure", (value: unknown) => parseAxNode({ ...node, secure: value })?.secure, false],
] as const

describe.each(OPTIONAL_BOOLEANS)("the optional boolean %s", (_field, read, whenAbsent) => {
  it("#given true or false #when the reply is parsed #then the value is kept", () => {
    expect([read(true), read(false)]).toEqual([true, false])
  })

  it("#given no value #when the reply is parsed #then the reply is accepted", () => {
    expect([read(undefined), read(null)]).toEqual([whenAbsent, whenAbsent])
  })

  it("#given a value of the wrong type #when the reply is parsed #then the whole reply is refused", () => {
    expect(["false", 0, {}].map(read)).toEqual([undefined, undefined, undefined])
  })
})
