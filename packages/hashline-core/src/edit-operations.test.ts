import { describe, expect, it } from "bun:test"
import { applyHashlineEdits, applyHashlineEditsWithReport } from "./edit-operations"
import {
  applyAppend,
  applyInsertAfter,
  applyPrepend,
  applyReplaceLines,
  applySetLine,
} from "./edit-operation-primitives"
import { computeLineHash } from "./hash-computation"
import type { HashlineEdit } from "./types"

function anchorFor(lines: string[], line: number): string {
  return `${line}#${computeLineHash(line, lines[line - 1])}`
}

describe("hashline edit operations", () => {
  it("applies set_line with LINE#ID anchor", () => {
    //#given
    const lines = ["line 1", "line 2", "line 3"]

    //#when
    const result = applySetLine(lines, anchorFor(lines, 2), "new line 2")

    //#then
    expect(result).toEqual(["line 1", "new line 2", "line 3"])
  })

  it("applies replace_lines with LINE#ID anchors", () => {
    //#given
    const lines = ["line 1", "line 2", "line 3", "line 4"]

    //#when
    const result = applyReplaceLines(lines, anchorFor(lines, 2), anchorFor(lines, 3), "replaced")

    //#then
    expect(result).toEqual(["line 1", "replaced", "line 4"])
  })

  it("applies insert_after with LINE#ID anchor", () => {
    //#given
    const lines = ["line 1", "line 2", "line 3"]

    //#when
    const result = applyInsertAfter(lines, anchorFor(lines, 2), "inserted")

    //#then
    expect(result).toEqual(["line 1", "line 2", "inserted", "line 3"])
  })

  it("applies insert_before with LINE#ID anchor", () => {
    //#given
    const lines = ["line 1", "line 2", "line 3"]

    //#when
    const result = applyHashlineEdits(lines.join("\n"), [
      { op: "prepend", pos: anchorFor(lines, 2), lines: "before 2" },
    ])

    //#then
    expect(result).toEqual("line 1\nbefore 2\nline 2\nline 3")
  })

  it("throws when insert_after receives empty text array", () => {
    //#given
    const lines = ["line 1", "line 2"]

    //#when / #then
    expect(() => applyInsertAfter(lines, anchorFor(lines, 1), [])).toThrow(/non-empty/i)
  })

  it("throws when insert_before receives empty text array", () => {
    //#given
    const lines = ["line 1", "line 2"]

    //#when / #then
    expect(() =>
      applyHashlineEdits(lines.join("\n"), [{ op: "prepend", pos: anchorFor(lines, 1), lines: [] }]),
    ).toThrow(/non-empty/i)
  })

  it("applies mixed edits in one pass", () => {
    //#given
    const content = "line 1\nline 2\nline 3"
    const lines = content.split("\n")
    const edits: HashlineEdit[] = [
      { op: "append", pos: anchorFor(lines, 1), lines: "inserted" },
      { op: "replace", pos: anchorFor(lines, 3), lines: "modified" },
    ]

    //#when
    const result = applyHashlineEdits(content, edits)

    //#then
    expect(result).toEqual("line 1\ninserted\nline 2\nmodified")
  })

  it("applies replace before prepend when both target same line", () => {
    //#given
    const content = "line 1\nline 2\nline 3"
    const lines = content.split("\n")
    const edits: HashlineEdit[] = [
      { op: "prepend", pos: anchorFor(lines, 2), lines: "before line 2" },
      { op: "replace", pos: anchorFor(lines, 2), lines: "modified line 2" },
    ]

    //#when
    const result = applyHashlineEdits(content, edits)

    //#then
    expect(result).toEqual("line 1\nbefore line 2\nmodified line 2\nline 3")
  })

  it("appends where a deleted last line was", () => {
    // given
    const lines = ["first", "last"]

    // when
    const result = applyHashlineEdits(lines.join("\n"), [
      { op: "replace", pos: anchorFor(lines, 2), lines: [] },
      { op: "append", pos: anchorFor(lines, 2), lines: "after" },
    ])

    // then
    expect(result).toBe("first\nafter")
  })

  // An append on a replaced anchor is written as sent: the file holds no line it could be echoing there.
  it.each<{ shape: string; replaced: number; replacement: string | string[]; appended: string[]; expected: string }>([
    { shape: "one line", replaced: 1, replacement: "A", appended: ["A", "after"], expected: "one\nA\nA\nafter\nnext" },
    { shape: "one line", replaced: 1, replacement: "A", appended: ["old"], expected: "one\nA\nold\nnext" },
    {
      shape: "one line",
      replaced: 1,
      replacement: "A",
      appended: ["old", "after"],
      expected: "one\nA\nold\nafter\nnext",
    },
    {
      shape: "one line",
      replaced: 1,
      replacement: "A",
      appended: ["next", "after"],
      expected: "one\nA\nnext\nafter\nnext",
    },
    {
      shape: "multi-line",
      replaced: 1,
      replacement: ["A", "B"],
      appended: ["A", "after"],
      expected: "one\nA\nB\nA\nafter\nnext",
    },
    { shape: "multi-line", replaced: 1, replacement: ["A", "B"], appended: ["B"], expected: "one\nA\nB\nB\nnext" },
    {
      shape: "multi-line",
      replaced: 1,
      replacement: ["A", "B"],
      appended: ["B", "after"],
      expected: "one\nA\nB\nB\nafter\nnext",
    },
    {
      shape: "multi-line",
      replaced: 1,
      replacement: ["A", "B"],
      appended: ["old", "after"],
      expected: "one\nA\nB\nold\nafter\nnext",
    },
    {
      shape: "multi-line",
      replaced: 1,
      replacement: ["A", "B"],
      appended: ["next", "after"],
      expected: "one\nA\nB\nnext\nafter\nnext",
    },
    { shape: "shortened", replaced: 2, replacement: "A", appended: ["A", "after"], expected: "one\nA\nA\nafter\nnext" },
    {
      shape: "shortened",
      replaced: 2,
      replacement: "A",
      appended: ["old 2", "after"],
      expected: "one\nA\nold 2\nafter\nnext",
    },
    { shape: "shortened", replaced: 2, replacement: "A", appended: ["next"], expected: "one\nA\nnext\nnext" },
    {
      shape: "shortened",
      replaced: 2,
      replacement: "A",
      appended: ["next", "after"],
      expected: "one\nA\nnext\nafter\nnext",
    },
    { shape: "deleted", replaced: 1, replacement: [], appended: ["old", "after"], expected: "one\nold\nafter\nnext" },
    { shape: "deleted", replaced: 1, replacement: [], appended: ["next"], expected: "one\nnext\nnext" },
    { shape: "deleted", replaced: 1, replacement: [], appended: ["next", "after"], expected: "one\nnext\nafter\nnext" },
  ])("appends $appended after a $shape replacement of its anchor", ({ replaced, replacement, appended, expected }) => {
    // given
    const lines = replaced === 1 ? ["one", "old", "next"] : ["one", "old 1", "old 2", "next"]
    const anchor = anchorFor(lines, replaced + 1)
    const end = replaced === 1 ? {} : { end: anchor }

    // when
    const result = applyHashlineEdits(lines.join("\n"), [
      { op: "replace", pos: anchorFor(lines, 2), ...end, lines: replacement },
      { op: "append", pos: anchor, lines: appended },
    ])

    // then
    expect(result).toBe(expected)
  })

  it.each<{ op: "append" | "prepend"; anchorAt: number; inserted: string[]; expected: string }>([
    { op: "append", anchorAt: 3, inserted: ["echo", "insert"], expected: "first\necho\ninsert\nafter\necho\nlast" },
    { op: "prepend", anchorAt: 2, inserted: ["insert", "after"], expected: "first\ninsert\nafter\nafter\necho\nlast" },
  ])("keeps every line of an $op on a deleted range", ({ op, anchorAt, inserted, expected }) => {
    // given
    const lines = ["first", "b", "c", "after", "echo", "last"]

    // when
    const result = applyHashlineEdits(lines.join("\n"), [
      { op: "replace", pos: anchorFor(lines, 2), end: anchorFor(lines, 3), lines: [] },
      { op, pos: anchorFor(lines, anchorAt), lines: inserted },
    ])

    // then
    expect(result).toBe(expected)
  })

  it("keeps the indent that was sent when one unsplit line replaces several", () => {
    // given
    const lines = ["function f() {", "  const a = 1", "  return a", "}"]

    // when
    const result = applyHashlineEdits(lines.join("\n"), [
      { op: "replace", pos: anchorFor(lines, 2), end: anchorFor(lines, 3), lines: "// removed" },
    ])

    // then
    expect(result).toBe("function f() {\n// removed\n}")
  })

  it("keeps an append after the whole replacement of its anchor line", () => {
    //#given
    const lines = ["line 1", "line 2", "line 3"]

    //#when
    const result = applyHashlineEdits(lines.join("\n"), [
      { op: "replace", pos: anchorFor(lines, 2), lines: ["2a", "2b"] },
      { op: "append", pos: anchorFor(lines, 2), lines: "after" },
    ])

    //#then
    expect(result).toEqual("line 1\n2a\n2b\nafter\nline 3")
  })

  it("strips the echoed following line of a range that also has an append", () => {
    //#given
    const lines = ["line 1", "line 2", "line 3", "line 4"]

    //#when
    const result = applyHashlineEdits(lines.join("\n"), [
      { op: "replace", pos: anchorFor(lines, 2), end: anchorFor(lines, 3), lines: ["a", "b", "c", "line 4"] },
      { op: "append", pos: anchorFor(lines, 3), lines: "after" },
    ])

    //#then
    expect(result).toEqual("line 1\na\nb\nc\nafter\nline 4")
  })

  it("deduplicates identical insert edits in one pass", () => {
    //#given
    const content = "line 1\nline 2"
    const lines = content.split("\n")
    const edits: HashlineEdit[] = [
      { op: "append", pos: anchorFor(lines, 1), lines: "inserted" },
      { op: "append", pos: anchorFor(lines, 1), lines: "inserted" },
    ]

    //#when
    const result = applyHashlineEdits(content, edits)

    //#then
    expect(result).toEqual("line 1\ninserted\nline 2")
  })

  it("keeps literal backslash-n in plain string text", () => {
    //#given
    const lines = ["line 1", "line 2", "line 3"]

    //#when
    const result = applySetLine(lines, anchorFor(lines, 2), "join(\\n)")

    //#then
    expect(result).toEqual(["line 1", "join(\\n)", "line 3"])
  })

  it("strips copied hashline prefixes from multiline text", () => {
    //#given
    const lines = ["line 1", "line 2", "line 3"]

    //#when
    const result = applySetLine(lines, anchorFor(lines, 2), "1#VK|first\n2#NP|second")

    //#then
    expect(result).toEqual(["line 1", "first", "second", "line 3"])
  })

  it("autocorrects anchor echo for insert_after payload", () => {
    //#given
    const lines = ["line 1", "line 2"]

    //#when
    const result = applyInsertAfter(lines, anchorFor(lines, 1), ["line 1", "inserted"])

    //#then
    expect(result).toEqual(["line 1", "inserted", "line 2"])
  })

  it("throws when insert_after payload only repeats anchor line", () => {
    //#given
    const lines = ["line 1", "line 2"]

    //#when / #then
    expect(() => applyInsertAfter(lines, anchorFor(lines, 1), ["line 1"])).toThrow(/non-empty/i)
  })

  it("restores indentation for paired single-line replacement", () => {
    //#given
    const lines = ["if (x) {", "  return 1", "}"]

    //#when
    const result = applySetLine(lines, anchorFor(lines, 2), "return 2")

    //#then
    expect(result).toEqual(["if (x) {", "  return 2", "}"])
  })

  it("preserves intentional indentation removal (tab to no-tab)", () => {
    //#given
    const lines = ["# Title", "\t1절", "content"]

    //#when
    const result = applySetLine(lines, anchorFor(lines, 2), "1절")

    //#then
    expect(result).toEqual(["# Title", "1절", "content"])
  })

  it("preserves intentional indentation removal (spaces to no-spaces)", () => {
    //#given
    const lines = ["function foo() {", "    indented", "}"]

    //#when
    const result = applySetLine(lines, anchorFor(lines, 2), "indented")

    //#then
    expect(result).toEqual(["function foo() {", "indented", "}"])
  })

  it("strips boundary echo around replace_lines content", () => {
    //#given
    const lines = ["before", "old 1", "old 2", "after"]

    //#when
    const result = applyReplaceLines(lines, anchorFor(lines, 2), anchorFor(lines, 3), [
      "before",
      "new 1",
      "new 2",
      "after",
    ])

    //#then
    expect(result).toEqual(["before", "new 1", "new 2", "after"])
  })

  it("preserves last replacement line when indentation differs from surrounding context", () => {
    //#given - re-indentation where closing brace indent deepens
    const lines = ["    before_context", "old_line_1", "old_line_2", "old_line_3", "    after_context"]

    //#when - replace 3 lines with 4; last line has deeper indent than line after range
    const result = applyReplaceLines(lines, anchorFor(lines, 2), anchorFor(lines, 4), [
      "    before_context", // exact copy of line[0] → genuine echo, should strip
      "new_line_1",
      "new_line_2",
      "      after_context", // deeper indent than line[4] → NOT an echo, should keep
    ])

    //#then
    expect(result).toEqual([
      "    before_context",
      "new_line_1",
      "new_line_2",
      "      after_context",
      "    after_context",
    ])
  })

  it("restores indentation for first replace_lines entry", () => {
    //#given
    const lines = ["if (x) {", "  return 1", "  return 2", "}"]

    //#when
    const result = applyReplaceLines(lines, anchorFor(lines, 2), anchorFor(lines, 3), ["return 3", "return 4"])

    //#then
    expect(result).toEqual(["if (x) {", "  return 3", "  return 4", "}"])
  })

  it("preserves blank lines and indentation in range replace (no false unwrap)", () => {
    //#given, reproduces the 애국가 bug where blank+indented lines collapse
    const lines = [
      "",
      "동해물과 백두산이 마르고 닳도록",
      "하느님이 보우하사 우리나라 만세",
      "",
      "무궁화 삼천리 화려강산",
      "대한사람 대한으로 길이 보전하세",
      "",
    ]

    //#when, replace the range with indented version (blank lines preserved)
    const result = applyReplaceLines(lines, anchorFor(lines, 1), anchorFor(lines, 7), [
      "",
      "  동해물과 백두산이 마르고 닳도록",
      "  하느님이 보우하사 우리나라 만세",
      "",
      "  무궁화 삼천리 화려강산",
      "  대한사람 대한으로 길이 보전하세",
      "",
    ])

    //#then, all 7 lines preserved with indentation, not collapsed to 3
    expect(result).toEqual([
      "",
      "  동해물과 백두산이 마르고 닳도록",
      "  하느님이 보우하사 우리나라 만세",
      "",
      "  무궁화 삼천리 화려강산",
      "  대한사람 대한으로 길이 보전하세",
      "",
    ])
  })

  it("collapses wrapped replacement span back to unique original single line", () => {
    //#given
    const lines = ['const request = buildRequest({ method: "GET", retries: 3 })', "const done = true"]

    //#when
    const result = applyReplaceLines(lines, anchorFor(lines, 1), anchorFor(lines, 1), [
      "const request = buildRequest({",
      'method: "GET", retries: 3 })',
    ])

    //#then
    expect(result).toEqual(['const request = buildRequest({ method: "GET", retries: 3 })', "const done = true"])
  })

  it("keeps wrapped replacement when canonical match is not unique in original lines", () => {
    //#given
    const lines = ["const query = a + b", "const query = a+b", "const done = true"]

    //#when
    const result = applyReplaceLines(lines, anchorFor(lines, 1), anchorFor(lines, 2), ["const query = a +", "b"])

    //#then
    expect(result).toEqual(["const query = a +", "b", "const done = true"])
  })

  it("keeps wrapped replacement when same canonical candidate appears multiple times", () => {
    //#given
    const lines = ["const expression = alpha + beta + gamma", "const done = true"]

    //#when
    const result = applyReplaceLines(lines, anchorFor(lines, 1), anchorFor(lines, 1), [
      "const expression = alpha +",
      "beta + gamma",
      "const expression = alpha +",
      "beta + gamma",
    ])

    //#then
    expect(result).toEqual([
      "const expression = alpha +",
      "beta + gamma",
      "const expression = alpha +",
      "beta + gamma",
      "const done = true",
    ])
  })

  it("keeps wrapped replacement when canonical match is shorter than threshold", () => {
    //#given
    const lines = ["a + b", "const done = true"]

    //#when
    const result = applyReplaceLines(lines, anchorFor(lines, 1), anchorFor(lines, 1), ["a +", "b"])

    //#then
    expect(result).toEqual(["a +", "b", "const done = true"])
  })

  it("applies append and prepend operations", () => {
    //#given
    const content = "line 1\nline 2"

    //#when
    const result = applyHashlineEdits(content, [
      { op: "append", lines: ["line 3"] },
      { op: "prepend", lines: ["line 0"] },
    ])

    //#then
    expect(result).toEqual("line 0\nline 1\nline 2\nline 3")
  })

  it("appends to empty file without extra blank line", () => {
    //#given
    const lines = [""]

    //#when
    const result = applyAppend(lines, ["line1"])

    //#then
    expect(result).toEqual(["line1"])
  })

  it("prepends to empty file without extra blank line", () => {
    //#given
    const lines = [""]

    //#when
    const result = applyPrepend(lines, ["line1"])

    //#then
    expect(result).toEqual(["line1"])
  })

  it("autocorrects single-line merged replacement into original line count", () => {
    //#given
    const lines = ["const a = 1;", "const b = 2;"]

    //#when
    const result = applyReplaceLines(lines, anchorFor(lines, 1), anchorFor(lines, 2), "const a = 10; const b = 20;")

    //#then
    expect(result).toEqual(["const a = 10;", "const b = 20;"])
  })

  it.each<{ shape: string; old: string[]; sent: string; expected: string[] }>([
    {
      shape: "indents every line, also one that did not change",
      old: ["  const a = 1;", "  const b = 2;"],
      sent: "const a = 10; const b = 2;",
      expected: ["  const a = 10;", "  const b = 2;"],
    },
    {
      shape: "keeps the indentation of each old line",
      old: ["  open(1);", "    step(2);", "  close(3);"],
      sent: "  open(1); step(20); close(3);",
      expected: ["  open(1);", "    step(20);", "  close(3);"],
    },
  ])("splits joined statements with changed values and $shape", ({ old, sent, expected }) => {
    //#given
    const lines = ["before", ...old, "after"]

    //#when
    const result = applyReplaceLines(lines, anchorFor(lines, 2), anchorFor(lines, old.length + 1), sent)

    //#then
    expect(result).toEqual(["before", ...expected, "after"])
  })

  it.each<{ shape: string; old: string[]; sent: string }>([
    { shape: "the old lines in a comment", old: ["a = 1;", "b = 2;"], sent: "// a = 1; b = 2;" },
    { shape: "the old lines in a string", old: ["a = 1;", "b = 2;"], sent: 'log("a = 1; b = 2;")' },
    { shape: "text before the first old line", old: ["foo();", "bar();"], sent: "await foo(); bar();" },
    { shape: "text after the last old line", old: ["foo();", "bar();"], sent: "foo(); bar(); baz()" },
    { shape: "a one-line block", old: ["x = 1;", "y = 2;"], sent: "if (ok) { x = 1; y = 2; }" },
    {
      shape: "a one-line block that closes early",
      old: ["x = 1;", "y = 2;"],
      sent: "x = (() => { return 1; y = 2; })();",
    },
    { shape: "a for header", old: ["let i = 0;", "i < 3;", "go(i);"], sent: "for (let i = 0; i < 3; i++) go(i);" },
    { shape: "a separator in a string", old: ["a = 1;", "b = 2;"], sent: 'a = "1; b = 2";' },
    { shape: "a separator in a regular expression", old: ["a = 1;", "b = 2;"], sent: "a = /1; b = 2/;" },
    { shape: "a comment before the separator", old: ["a = 1;", "b = 2;"], sent: "a = 10 // was 1; b = 2;" },
    { shape: "a comment between the statements", old: ["a = 1;", "b = 2;"], sent: "a = 10; /* b is */ b = 20;" },
    { shape: "a comment that starts with two dashes", old: ["a = 1;", "b = 2;"], sent: "a = 10 -- was 1; b = 2;" },
    { shape: "a condition over both statements", old: ["a = 1;", "b = 2;"], sent: "if ok: a = 1; b = 2;" },
    {
      shape: "other statements of the same count",
      old: ["const a = 1;", "const b = 2;"],
      sent: "const a = 1; log(a);",
    },
    { shape: "statements in place of comments", old: ["// one", "// two"], sent: "const a = 1; const b = 2;" },
    { shape: "the old statements joined", old: ["foo();", "bar();"], sent: "foo(); bar();" },
    { shape: "a rewrapped paragraph", old: ["Hello world,", "how are you"], sent: "Hello world, how are you" },
    { shape: "a collapsed call", old: ["foo(", "a,", "b", ")"], sent: "foo(a, b)" },
    { shape: "a collapsed condition", old: ["if (a &&", "b) {"], sent: "if (a && b) {" },
    { shape: "a collapsed condition without its operator", old: ["if (a ||", "b) {"], sent: "if (a b) {" },
    {
      shape: "joined statements with another indentation",
      old: ["  a = 1;", "  b = 2;"],
      sent: "    a = 10; b = 2;",
    },
  ])("writes $shape as it was sent", ({ old, sent }) => {
    //#given
    const lines = ["before", ...old, "after"]

    //#when
    const result = applyReplaceLines(lines, anchorFor(lines, 2), anchorFor(lines, old.length + 1), sent)

    //#then
    expect(result).toEqual(["before", sent, "after"])
  })

  it("throws on overlapping range edits", () => {
    //#given
    const content = "line 1\nline 2\nline 3\nline 4\nline 5"
    const lines = content.split("\n")
    const edits: HashlineEdit[] = [
      { op: "replace", pos: anchorFor(lines, 1), end: anchorFor(lines, 3), lines: "replaced A" },
      { op: "replace", pos: anchorFor(lines, 2), end: anchorFor(lines, 4), lines: "replaced B" },
    ]

    //#when / #then
    expect(() => applyHashlineEdits(content, edits)).toThrow(/overlapping/i)
  })

  const FIVE = ["line 1", "line 2", "line 3", "line 4", "line 5"]
  type PlacedEdit = { op: HashlineEdit["op"]; at: number; to?: number; text: string }
  const place = ({ op, at, to, text }: PlacedEdit): HashlineEdit =>
    op === "replace"
      ? { op, pos: anchorFor(FIVE, at), ...(to ? { end: anchorFor(FIVE, to) } : {}), lines: text }
      : { op, pos: anchorFor(FIVE, at), lines: text }
  const range: PlacedEdit = { op: "replace", at: 2, to: 4, text: "range" }

  it.each<{ shape: string; edits: PlacedEdit[] }>([
    { shape: "a one-line replace of the first line of a range", edits: [range, { op: "replace", at: 2, text: "x" }] },
    { shape: "a one-line replace in the middle of a range", edits: [range, { op: "replace", at: 3, text: "x" }] },
    { shape: "a one-line replace of the last line of a range", edits: [range, { op: "replace", at: 4, text: "x" }] },
    { shape: "a one-line replace sent before the range", edits: [{ op: "replace", at: 3, text: "x" }, range] },
    { shape: "a range of one line in a range", edits: [range, { op: "replace", at: 3, to: 3, text: "x" }] },
    {
      shape: "two one-line replaces of one line",
      edits: [
        { op: "replace", at: 3, text: "x" },
        { op: "replace", at: 3, text: "y" },
      ],
    },
    {
      shape: "a one-line replace in a range behind a shorter range",
      edits: [
        { op: "replace", at: 1, text: "first" },
        { op: "replace", at: 2, to: 5, text: "range" },
        { op: "replace", at: 5, text: "x" },
      ],
    },
    { shape: "an append after the first line of a range", edits: [range, { op: "append", at: 2, text: "x" }] },
    { shape: "an append after a middle line of a range", edits: [range, { op: "append", at: 3, text: "x" }] },
    { shape: "a prepend before a middle line of a range", edits: [range, { op: "prepend", at: 3, text: "x" }] },
    { shape: "a prepend before the last line of a range", edits: [range, { op: "prepend", at: 4, text: "x" }] },
    { shape: "an insert sent before the range", edits: [{ op: "append", at: 3, text: "x" }, range] },
  ])("refuses $shape", ({ edits }) => {
    //#given
    const content = FIVE.join("\n")

    //#when / #then
    expect(() => applyHashlineEdits(content, edits.map(place))).toThrow(/overlapping/i)
  })

  it.each<{ shape: string; edits: PlacedEdit[]; expected: string[] }>([
    {
      shape: "an append after the line before a range",
      edits: [range, { op: "append", at: 1, text: "x" }],
      expected: ["line 1", "x", "range", "line 5"],
    },
    {
      shape: "a prepend before the first line of a range",
      edits: [range, { op: "prepend", at: 2, text: "x" }],
      expected: ["line 1", "x", "range", "line 5"],
    },
    {
      shape: "an append after the last line of a range",
      edits: [range, { op: "append", at: 4, text: "x" }],
      expected: ["line 1", "range", "x", "line 5"],
    },
    {
      shape: "a prepend before the line after a range",
      edits: [range, { op: "prepend", at: 5, text: "x" }],
      expected: ["line 1", "range", "x", "line 5"],
    },
    {
      shape: "one-line replaces of both neighbours of a range",
      edits: [range, { op: "replace", at: 1, text: "x" }, { op: "replace", at: 5, text: "y" }],
      expected: ["x", "range", "y"],
    },
    {
      shape: "inserts around a one-line replace",
      edits: [
        { op: "replace", at: 3, text: "new" },
        { op: "prepend", at: 3, text: "x" },
        { op: "append", at: 3, text: "y" },
      ],
      expected: ["line 1", "line 2", "x", "new", "y", "line 4", "line 5"],
    },
    {
      shape: "the same one-line replace sent twice",
      edits: [
        { op: "replace", at: 3, text: "new" },
        { op: "replace", at: 3, text: "new" },
      ],
      expected: ["line 1", "line 2", "new", "line 4", "line 5"],
    },
  ])("applies $shape", ({ edits, expected }) => {
    //#when
    const result = applyHashlineEdits(FIVE.join("\n"), edits.map(place))

    //#then
    expect(result).toBe(expected.join("\n"))
  })

  it.each<{ shape: string; edits: (lines: string[]) => HashlineEdit[]; expected: string[] }>([
    {
      shape: "a replacement that ends like the insert after it",
      edits: (lines) => [
        { op: "replace", pos: anchorFor(lines, 2), end: anchorFor(lines, 2), lines: ["a", "}"] },
        { op: "prepend", pos: anchorFor(lines, 3), lines: ["}", "b"] },
      ],
      expected: ["one", "a", "}", "}", "b", "three", "four"],
    },
    {
      shape: "a replacement that ends like the replacement after it",
      edits: (lines) => [
        { op: "replace", pos: anchorFor(lines, 2), end: anchorFor(lines, 2), lines: ["a", "}"] },
        { op: "replace", pos: anchorFor(lines, 3), lines: "}" },
      ],
      expected: ["one", "a", "}", "}", "four"],
    },
    {
      shape: "a line that moves down into the next replacement",
      edits: (lines) => [
        { op: "replace", pos: anchorFor(lines, 1), lines: "zero" },
        { op: "replace", pos: anchorFor(lines, 2), end: anchorFor(lines, 2), lines: ["one", "a"] },
      ],
      expected: ["zero", "one", "a", "three", "four"],
    },
    {
      shape: "a replacement that repeats the surviving line behind the insert after it",
      edits: (lines) => [
        { op: "replace", pos: anchorFor(lines, 2), end: anchorFor(lines, 2), lines: ["a", "three"] },
        { op: "prepend", pos: anchorFor(lines, 3), lines: "x" },
      ],
      expected: ["one", "a", "x", "three", "four"],
    },
    {
      shape: "an insert before a deleted end of the file",
      edits: (lines) => [
        { op: "replace", pos: anchorFor(lines, 3), end: anchorFor(lines, 4), lines: [] },
        { op: "prepend", pos: anchorFor(lines, 3), lines: ["x", "y"] },
      ],
      expected: ["one", "two", "x", "y"],
    },
  ])("applies neighbouring edits with $shape", ({ edits, expected }) => {
    //#given
    const lines = ["one", "two", "three", "four"]

    //#when
    const result = applyHashlineEdits(lines.join("\n"), edits(lines))

    //#then
    expect(result).toBe(expected.join("\n"))
  })

  it("numbers the refused edits in the order they were sent", () => {
    //#given
    const edits = [
      { op: "replace", at: 5, text: "last" },
      { op: "append", at: 3, text: "x" },
      range,
    ] satisfies PlacedEdit[]

    //#when / #then
    expect(() => applyHashlineEdits(FIVE.join("\n"), edits.map(place))).toThrow(/edit 2\b.*edit 3\b/)
  })

  it("allows non-overlapping range edits", () => {
    //#given
    const content = "line 1\nline 2\nline 3\nline 4\nline 5"
    const lines = content.split("\n")
    const edits: HashlineEdit[] = [
      { op: "replace", pos: anchorFor(lines, 1), end: anchorFor(lines, 2), lines: "replaced A" },
      { op: "replace", pos: anchorFor(lines, 4), end: anchorFor(lines, 5), lines: "replaced B" },
    ]

    //#when
    const result = applyHashlineEdits(content, edits)

    //#then
    expect(result).toEqual("replaced A\nline 3\nreplaced B")
  })
})

describe("dedupe anchor canonicalization", () => {
  it("deduplicates edits with whitespace-variant anchors", () => {
    //#given
    const content = "line 1\nline 2"
    const lines = content.split("\n")
    const canonical = `1#${computeLineHash(1, lines[0])}`
    const spaced = ` 1 # ${computeLineHash(1, lines[0])} `

    //#when
    const report = applyHashlineEditsWithReport(content, [
      { op: "append", pos: canonical, lines: ["inserted"] },
      { op: "append", pos: spaced, lines: ["inserted"] },
    ])

    //#then
    expect(report.deduplicatedEdits).toBe(1)
    expect(report.content).toBe("line 1\ninserted\nline 2")
  })
})
