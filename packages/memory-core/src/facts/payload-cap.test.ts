import { describe, expect, test } from "bun:test"
import { projectTranscriptEntries, TOOL_RESULT_TRUNCATE_LIMIT, type TranscriptEntry } from "../journal/entries"

import {
  MAX_FACTS_PAYLOAD_BYTES,
  measureFactsPayloadBytes,
  selectCappedFactsBatch,
  serializeFactsPayload,
} from "./payload-cap"
import type { FactsPayload } from "./extraction"
import { FACTS_QUEUE_VERSION, type FactsQueueEntry } from "./schema"

const T0 = new Date("2026-08-16T00:00:00.000Z")
const ENVELOPE = {
  version: 1,
  identity: "facts-agent",
  today: "2026-08-16",
  knownPeople: [],
  primaryHuman: { slug: "human", aliases: [] },
} as const satisfies Omit<FactsPayload, "entries">

function entry(
  conversationId: string,
  endMessageId: string,
  endSnapshotLine: number,
  options: { readonly text?: string; readonly enqueuedAt?: Date } = {},
): FactsQueueEntry {
  return {
    version: FACTS_QUEUE_VERSION,
    identity: "facts-agent",
    sessionId: conversationId,
    conversationId,
    range: {
      start_message_id: `${endMessageId}-start`,
      end_message_id: endMessageId,
      start_line: Math.max(endSnapshotLine - 1, 0),
      end_snapshot_line: endSnapshotLine,
    },
    enqueuedAt: (options.enqueuedAt ?? T0).toISOString(),
    entries: [
      {
        kind: "user",
        text: options.text ?? `${conversationId}/${endMessageId}`,
        captured_at: T0.toISOString(),
        source_line_id: `${endMessageId}:user`,
        source_message_id: endMessageId,
      },
    ],
  }
}

function endpoints(selected: readonly FactsQueueEntry[]): readonly string[] {
  return selected.map((candidate) => `${candidate.conversationId}/${candidate.range.end_message_id}`)
}

/** Grows one entry's transcript text until the whole payload measures exactly `target` bytes. */
function entrySizedTo(
  conversationId: string,
  endMessageId: string,
  endSnapshotLine: number,
  target: number,
): FactsQueueEntry {
  let padding = 1
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = entry(conversationId, endMessageId, endSnapshotLine, { text: "x".repeat(padding) })
    const bytes = measureFactsPayloadBytes({ ...ENVELOPE, entries: [candidate] })
    if (bytes === target) return candidate
    if (bytes > target) throw new Error(`cannot size entry to ${target} bytes (overshot at ${bytes})`)
    padding += target - bytes
  }
  throw new Error(`entry sizing did not converge on ${target} bytes`)
}

describe("facts payload measurement", () => {
  for (const assignment of ['token=${FOO}${BAR}"private-tail"', "password=alice@example.org:private-tail"]) {
    test(`#given ${assignment} #then both plain and JSON commands mask the entire value`, () => {
      for (const text of [assignment, JSON.stringify({ command: assignment })]) {
        const serialized = serializeFactsPayload({ ...ENVELOPE, entries: [entry("alpha", "m1", 1, { text })] })
        const result = JSON.parse(serialized).entries[0].entries[0].text
        expect(text === assignment ? result : JSON.parse(result).command).toBe("***")
      }
    })
  }

  test("#given a backslash run longer than the retained window #then a password suffix remains masked", () => {
    const resultText = JSON.stringify({
      command: `keep password="first ${"\\".repeat(5000)}private-tail" token="$TOKEN"`,
    })
    const entries = projectTranscriptEntries(
      { kind: "assistant", messageId: "m1", toolCalls: [{ callId: "t1", resultText }] },
      T0.toISOString(),
    )
    const serialized = serializeFactsPayload({ ...ENVELOPE, entries: [{ ...entry("alpha", "m1", 1), entries }] })
    expect(serialized).not.toContain("private-tail")
    expect(serialized).toContain("$TOKEN")
  })

  test("#given an escaped JSON credential key #then dispatch masks its value in context", () => {
    const text = String.raw`{"nested":{"pass\u0077ord":"hunter2Abrx9","other":"visible"}}`
    const serialized = serializeFactsPayload({ ...ENVELOPE, entries: [entry("alpha", "m1", 1, { text })] })
    expect(JSON.parse(JSON.parse(serialized).entries[0].entries[0].text)).toEqual({
      nested: { password: "***", other: "visible" },
    })
  })

  test("#given URLs in free text and escaped tool JSON #then dispatch removes userinfo", () => {
    const text = String.raw`https://alice:private-value@example.org git@host:path {"url":"https:\/\/bob:private-value@example.org"}`
    const serialized = serializeFactsPayload({ ...ENVELOPE, entries: [entry("alpha", "m1", 1, { text })] })
    expect(serialized).not.toContain("private-value")
    expect(serialized).toContain("https://***:***@example.org ***@host:path")
  })

  test("#given credentials outside transcript bodies #then dispatch masks metadata without changing the queue", () => {
    const queued = entry("alpha", "m1", 1)
    const tool = { ...queued.entries[0], kind: "tool_call" as const, name: "tool password=private-name" }
    const payload = {
      ...ENVELOPE,
      knownPeople: [{ slug: "person", displayName: "password=private-display", aliases: ["token=private-alias"] }],
      primaryHuman: { ...ENVELOPE.primaryHuman, aliases: ["password=private-human"] },
      entries: [{ ...queued, entries: [tool] }],
    }
    const before = JSON.stringify(payload)
    const serialized = serializeFactsPayload(payload)
    expect(serialized).not.toContain("private-")
    expect(JSON.parse(serialized).entries[0].entries[0].name).toBe("tool ***")
    expect(measureFactsPayloadBytes(payload)).toBe(Buffer.byteLength(serialized))
    expect(JSON.stringify(payload)).toBe(before)
  })

  test.each(["x", "\\"])(
    "#given a journal cut through %s inside a quoted credential #then both ends are masked",
    (boundary) => {
      const prefix = 'keep-this password="first private-suffix'
      const padding =
        Math.ceil((TOOL_RESULT_TRUNCATE_LIMIT * 3) / 4) - 1 - JSON.stringify({ command: prefix }).slice(0, -2).length
      const text = JSON.stringify({
        command: `${prefix}${"x".repeat(padding)}${boundary}${"x".repeat(2000)}private-end"`,
      })
      const entries = projectTranscriptEntries(
        { kind: "assistant", messageId: "m1", toolCalls: [{ callId: "t1", argsText: text, resultText: text }] },
        T0.toISOString(),
      )
      const payload = { ...ENVELOPE, entries: [{ ...entry("alpha", "m1", 1), entries }] }
      const before = JSON.stringify(payload)
      expect(before.match(/private-suffix/g)).toHaveLength(2)

      const serialized = serializeFactsPayload(payload)

      expect(serialized).not.toContain("private-suffix")
      expect(serialized).not.toContain("private-end")
      expect(serialized.match(/keep-this/g)).toHaveLength(2)
      expect(measureFactsPayloadBytes(payload)).toBe(Buffer.byteLength(serialized))
      expect(JSON.stringify(payload)).toBe(before)
    },
  )

  test("#given a retained tail starting inside an escaped quote #then the quote cannot end the secret", () => {
    const tailLength = Math.floor(TOOL_RESULT_TRUNCATE_LIMIT / 4)
    const suffix = "private-tail".padEnd(tailLength - '\\"\\""}'.length, "x")
    const resultText = JSON.stringify({ command: `keep password="first ${"x".repeat(5000)}\\"${suffix}"` })
    expect(resultText.slice(-tailLength)).toStartWith('\\"private-tail')
    const entries = projectTranscriptEntries(
      { kind: "assistant", messageId: "m1", toolCalls: [{ callId: "t1", resultText }] },
      T0.toISOString(),
    )
    const payload = { ...ENVELOPE, entries: [{ ...entry("alpha", "m1", 1), entries }] }
    const serialized = serializeFactsPayload(payload)
    expect(serialized).toContain("keep")
    expect(serialized).not.toContain("private-tail")
  })

  test.each([
    '\\"private-tail',
    '\\" region=prod private-tail',
    '\\" region=$PROD private-tail',
    `\\" region='$PROD' private-tail`,
    ` region='$PROD' private-tail`,
    "\\u0022 region=$PROD private-tail",
    " region=$PROD private-tail",
    '\\\\" region=prod private-tail',
    "\\u0022 region=prod private-tail",
    " region=prod private-tail",
  ])(
    "#given a legacy queue row split inside an escape before %s #then dispatch masks it without reprojection",
    (suffix) => {
      const head = '{"command":"keep password=\\"first '.padEnd(3072, "x")
      const tail = `${suffix}\\" token=\\"$TOKEN\\"`.padEnd(1022, " ") + '"}'
      const queued = entry("alpha", "m1", 1)
      const tool = {
        ...queued.entries[0],
        kind: "tool_call" as const,
        resultText: `${head}\n…[truncated 2000 chars]…\n${tail}`,
      }
      const payload = { ...ENVELOPE, entries: [{ ...queued, entries: [tool] }] }
      const before = JSON.stringify(payload)
      const serialized = serializeFactsPayload(payload)
      expect(serialized).not.toContain("private-tail")
      expect(serialized).toContain("$TOKEN")
      expect(measureFactsPayloadBytes(payload)).toBe(Buffer.byteLength(serialized))
      expect(JSON.stringify(payload)).toBe(before)
    },
  )

  test.each(['\\" region=prod', " region='$PROD'"])(
    "#given a cut before %s inside a password #then its suffix stays masked",
    (fragment) => {
      const tail = `${fragment} private-tail\\" token=\\"$TOKEN\\"`
      const suffix = tail.padEnd(Math.floor(TOOL_RESULT_TRUNCATE_LIMIT / 4) - 2, " ")
      const escaped = fragment.startsWith(" ") ? '\\\\\\"' : "\\\\"
      const resultText = `{"command":"keep password=\\"first ${"x".repeat(5000)}${escaped}${suffix}"}`
      const entries = projectTranscriptEntries(
        { kind: "assistant", messageId: "m1", toolCalls: [{ callId: "t1", resultText }] },
        T0.toISOString(),
      )
      const serialized = serializeFactsPayload({ ...ENVELOPE, entries: [{ ...entry("alpha", "m1", 1), entries }] })
      expect(serialized).not.toContain("private-tail")
      expect(serialized).toContain("$TOKEN")
    },
  )

  test.each([
    ['\\"', "private-token", '\\"'],
    ['\\"', "$TOKEN", '\\"'],
    ["\\u0022", "private-token", '\\"'],
    ["\\u0022", "$TOKEN", '\\"'],
    ["\\u0022", "private-token", "\\u0022"],
    ["\\u0022", "$TOKEN", "\\u0022"],
    ["\\u0022", "$TOKEN", ""],
    ['\\"', "$TOKEN retries=3", ""],
  ])(
    "#given a retained closing quote %s before token=%s delimited by %s #then the adjacent assignment is scanned independently",
    (quote, token, delimiter) => {
      const tail = `${quote} token=${delimiter}${token}${delimiter}`
      const suffix = tail.padEnd(Math.floor(TOOL_RESULT_TRUNCATE_LIMIT / 4) - 2, " ")
      const resultText = `{"command":"keep password=\\"first ${"x".repeat(5000)}${suffix}"}`
      const entries = projectTranscriptEntries(
        { kind: "assistant", messageId: "m1", toolCalls: [{ callId: "t1", resultText }] },
        T0.toISOString(),
      )
      const payload = { ...ENVELOPE, entries: [{ ...entry("alpha", "m1", 1), entries }] }
      const serialized = serializeFactsPayload(payload)
      expect(serialized).not.toContain("private-token")
      const tool = JSON.parse(serialized).entries[0].entries.find((item: TranscriptEntry) => item.kind === "tool_call")
      expect(JSON.parse(tool.resultText).command.trim()).toBe(
        token.startsWith("$") ? (delimiter ? 'keep *** token="$TOKEN"' : `keep *** token=${token}`) : "keep *** ***",
      )
    },
  )

  test.each(["token=$TOKEN retries=3", 'token="$TOKEN" retries=3;'])(
    "#given a clipped command ending in %s before another JSON field #then both fields remain readable",
    (options) => {
      const tail = `\\" ${JSON.stringify(options).slice(1, -1)}","cwd":"C:/tmp"}`
      const resultText = `{"command":"keep password=\\"first ${"x".repeat(5000)}${tail.padEnd(TOOL_RESULT_TRUNCATE_LIMIT / 4)}`
      const entries = projectTranscriptEntries(
        { kind: "assistant", messageId: "m1", toolCalls: [{ callId: "t1", resultText }] },
        T0.toISOString(),
      )
      const serialized = serializeFactsPayload({ ...ENVELOPE, entries: [{ ...entry("alpha", "m1", 1), entries }] })
      const tool = JSON.parse(serialized).entries[0].entries.find((item: TranscriptEntry) => item.kind === "tool_call")
      expect(JSON.parse(tool.resultText)).toEqual({ command: `keep *** ${options}`, cwd: "C:/tmp" })
    },
  )

  test("#given a quoted reference beside a secret #then tool JSON remains readable and retains the reference", () => {
    const argsText = JSON.stringify({
      command: 'password="synthetic phrase" token="$TOKEN"',
      password: "private-value",
    })
    const entries = projectTranscriptEntries(
      { kind: "assistant", messageId: "m1", toolCalls: [{ callId: "t1", argsText }] },
      T0.toISOString(),
    )
    const payload = { ...ENVELOPE, entries: [{ ...entry("alpha", "m1", 1), entries }] }
    const serialized = serializeFactsPayload(payload)
    const tool = JSON.parse(serialized).entries[0].entries.find((item: TranscriptEntry) => item.kind === "tool_call")
    expect(JSON.parse(tool.argsText)).toEqual({ command: '*** token="$TOKEN"', password: "***" })
  })

  test("#given clipped JSON tool fields #then the captured fragments are masked only at dispatch", () => {
    const command = 'password="private-command with spaces" keep-this'
    const text = JSON.stringify({ command: command + "x".repeat(5000) + ' token="private-tail value"' })
    const entries = projectTranscriptEntries(
      { kind: "assistant", messageId: "m1", toolCalls: [{ callId: "t1", argsText: text, resultText: text }] },
      T0.toISOString(),
    )
    const payload = { ...ENVELOPE, entries: [{ ...entry("alpha", "m1", 1), entries }] }
    const before = JSON.stringify(payload)
    expect(before).toContain("private-tail")

    const serialized = serializeFactsPayload(payload)

    expect(serialized).not.toContain("private-")
    expect(serialized.match(/keep-this/g)).toHaveLength(2)
    expect(measureFactsPayloadBytes(payload)).toBe(Buffer.byteLength(serialized))
    expect(JSON.stringify(payload)).toBe(before)
  })

  test("#given quoted secrets in messages and tool data #then only the serialized payload is masked", () => {
    const queued = entry("alpha", "m1", 1, { text: 'password="  private-message"' })
    const payload: FactsPayload = {
      ...ENVELOPE,
      entries: [
        {
          ...queued,
          entries: [
            ...queued.entries,
            {
              kind: "tool_call",
              argsText: JSON.stringify({
                token: `${"x".repeat(270)} private-args`,
                input: { command: 'password="private-command with spaces" keep-this' },
                keep: "visible",
              }),
              resultText: 'secret="  private-result"',
              captured_at: T0.toISOString(),
              source_line_id: "m2:tool",
              source_message_id: "m2",
            },
          ],
        },
      ],
    }
    const before = JSON.stringify(payload)

    const serialized = serializeFactsPayload(payload)

    expect(serialized).not.toContain("private-")
    expect(serialized).not.toContain("x".repeat(270))
    expect(serialized).toContain("visible")
    expect(serialized).toContain("keep-this")
    expect(measureFactsPayloadBytes(payload)).toBe(Buffer.byteLength(serialized))
    expect(JSON.stringify(payload)).toBe(before)
  })

  test("#given a payload #when it is measured #then the bytes equal the shared serializer's utf8 length", () => {
    // given
    const payload: FactsPayload = { ...ENVELOPE, entries: [entry("alpha", "m1", 1, { text: "café ☕" })] }

    // when
    const measured = measureFactsPayloadBytes(payload)

    // then: the writer and the measurement MUST agree byte for byte.
    expect(serializeFactsPayload(payload)).toBe(`${JSON.stringify(payload, null, 2)}\n`)
    expect(measured).toBe(Buffer.byteLength(serializeFactsPayload(payload), "utf8"))
    expect(measured).toBeGreaterThan(Buffer.byteLength(JSON.stringify(payload), "utf8"))
  })

  test("#given the cap constant #when it is read #then it is 131072 bytes", () => {
    // then
    expect(MAX_FACTS_PAYLOAD_BYTES).toBe(131_072)
  })
})

describe("facts capped batch selection", () => {
  test("#given a payload exactly at the cap #when selecting #then the entry is accepted, and one byte more is rejected", () => {
    // given
    const exact = entrySizedTo("alpha", "m1", 1, MAX_FACTS_PAYLOAD_BYTES)
    const over = entrySizedTo("beta", "m1", 1, MAX_FACTS_PAYLOAD_BYTES + 1)

    // when
    const accepted = selectCappedFactsBatch({ entries: [exact], envelope: ENVELOPE, now: T0 })
    const rejected = selectCappedFactsBatch({ entries: [over], envelope: ENVELOPE, now: T0 })

    // then
    expect(measureFactsPayloadBytes({ ...ENVELOPE, entries: [exact] })).toBe(MAX_FACTS_PAYLOAD_BYTES)
    expect(endpoints(accepted.selected)).toEqual(["alpha/m1"])
    expect(measureFactsPayloadBytes({ ...ENVELOPE, entries: [over] })).toBe(MAX_FACTS_PAYLOAD_BYTES + 1)
    expect(rejected.selected).toEqual([])
    expect(rejected.oversized.map((candidate) => candidate.range.end_message_id)).toEqual(["m1"])
  })

  test("#given a conversation whose newest entry fits but whose older one does not #when selecting #then prefix closure ships neither", () => {
    // given: naive newest-first would take alpha/m2 and strand alpha/m1 behind an advanced watermark.
    const older = entrySizedTo("alpha", "m1", 1, MAX_FACTS_PAYLOAD_BYTES - 200)
    const newer = entry("alpha", "m2", 2)
    const other = entry("beta", "m9", 1)

    // when
    const selection = selectCappedFactsBatch({
      entries: [older, newer, other],
      envelope: ENVELOPE,
      now: T0,
      maxBytes: MAX_FACTS_PAYLOAD_BYTES - 400,
    })

    // then
    expect(endpoints(selection.selected)).toEqual(["beta/m9"])
    expect(measureFactsPayloadBytes({ ...ENVELOPE, entries: selection.selected })).toBeLessThanOrEqual(
      MAX_FACTS_PAYLOAD_BYTES - 400,
    )
  })

  test("#given a middle entry that does not fit #when a tiny entry follows it #then the follower is held back too", () => {
    // given: alpha/m3 would fit beside alpha/m1, but shipping it while alpha/m2 stays queued
    // advances the consumed watermark past unextracted transcript - the loss closure forbids.
    const first = entry("alpha", "m1", 1, { text: "y".repeat(3_000) })
    const middle = entry("alpha", "m2", 2, { text: "z".repeat(3_000) })
    const last = entry("alpha", "m3", 3)
    const budget = measureFactsPayloadBytes({ ...ENVELOPE, entries: [first, last] }) + 100

    // when
    const selection = selectCappedFactsBatch({
      entries: [first, middle, last],
      envelope: ENVELOPE,
      now: T0,
      maxBytes: budget,
    })

    // then: the middle entry fits on its own, so it is a cap decision - not an oversize park.
    expect(measureFactsPayloadBytes({ ...ENVELOPE, entries: [middle] })).toBeLessThanOrEqual(budget)
    expect(endpoints(selection.selected)).toEqual(["alpha/m1"])
    expect(selection.oversized).toEqual([])
  })

  test("#given a fitting older entry #when its newer sibling does not fit #then only the closed prefix ships", () => {
    // given
    const older = entry("alpha", "m1", 1)
    const newer = entrySizedTo("alpha", "m2", 2, MAX_FACTS_PAYLOAD_BYTES)

    // when
    const selection = selectCappedFactsBatch({ entries: [older, newer], envelope: ENVELOPE, now: T0 })

    // then
    expect(endpoints(selection.selected)).toEqual(["alpha/m1"])
  })

  test("#given an entry waiting past 24 hours #when newer conversations compete for the cap #then the starved one is selected first", () => {
    // given: byte-identical rivals, so ONLY the waiting time can decide who wins the budget.
    const starved = entry("conv-a", "ma", 1, {
      text: "rival",
      enqueuedAt: new Date(T0.getTime() - 24 * 60 * 60_000),
    })
    const fresh = entry("conv-b", "mb", 1, { text: "rival", enqueuedAt: new Date(T0.getTime() - 60_000) })
    const budget = measureFactsPayloadBytes({ ...ENVELOPE, entries: [starved] })

    // when
    const selection = selectCappedFactsBatch({
      entries: [fresh, starved],
      envelope: ENVELOPE,
      now: T0,
      maxBytes: budget,
    })

    // then
    expect(measureFactsPayloadBytes({ ...ENVELOPE, entries: [fresh] })).toBe(budget)
    expect(endpoints(selection.selected)).toEqual(["conv-a/ma"])
  })

  test("#given an entry waiting just under 24 hours #when newer entries compete #then the newest wins the budget", () => {
    // given: same byte-identical rivals, one millisecond short of the override.
    const almostStarved = entry("conv-a", "ma", 1, {
      text: "rival",
      enqueuedAt: new Date(T0.getTime() - 24 * 60 * 60_000 + 1),
    })
    const fresh = entry("conv-b", "mb", 1, { text: "rival", enqueuedAt: new Date(T0.getTime() - 60_000) })
    const budget = measureFactsPayloadBytes({ ...ENVELOPE, entries: [fresh] })

    // when
    const selection = selectCappedFactsBatch({
      entries: [almostStarved, fresh],
      envelope: ENVELOPE,
      now: T0,
      maxBytes: budget,
    })

    // then
    expect(measureFactsPayloadBytes({ ...ENVELOPE, entries: [almostStarved] })).toBe(budget)
    expect(endpoints(selection.selected)).toEqual(["conv-b/mb"])
  })

  test("#given a multi-conversation batch #when everything fits #then entries ship ascending per conversation", () => {
    // given
    const entries = [entry("beta", "m9", 2), entry("alpha", "m2", 4), entry("beta", "m8", 1), entry("alpha", "m1", 3)]

    // when
    const selection = selectCappedFactsBatch({ entries, envelope: ENVELOPE, now: T0 })

    // then: markConsumed relies on ascending per-conversation order for its watermark writes.
    const alpha = selection.selected.filter((candidate) => candidate.conversationId === "alpha")
    const beta = selection.selected.filter((candidate) => candidate.conversationId === "beta")
    expect(alpha.map((candidate) => candidate.range.end_snapshot_line)).toEqual([3, 4])
    expect(beta.map((candidate) => candidate.range.end_snapshot_line)).toEqual([1, 2])
    expect(selection.selected).toHaveLength(4)
    expect(selection.oversized).toEqual([])
  })

  test("#given an oversized entry beside healthy ones #when selecting #then the oversized entry is reported and never truncated", () => {
    // given
    const oversized = entrySizedTo("alpha", "m1", 1, MAX_FACTS_PAYLOAD_BYTES + 1)
    const healthy = entry("beta", "m9", 1)

    // when
    const selection = selectCappedFactsBatch({ entries: [oversized, healthy], envelope: ENVELOPE, now: T0 })

    // then
    expect(endpoints(selection.selected)).toEqual(["beta/m9"])
    expect(selection.oversized).toEqual([oversized])
    expect(selection.oversized[0]?.entries).toEqual(oversized.entries)
  })

  test("#given an envelope that already exceeds the cap #when selecting #then nothing ships", () => {
    // given
    const envelope = { ...ENVELOPE, identity: "x".repeat(MAX_FACTS_PAYLOAD_BYTES) }

    // when
    const selection = selectCappedFactsBatch({ entries: [entry("alpha", "m1", 1)], envelope, now: T0 })

    // then
    expect(selection.selected).toEqual([])
    expect(selection.envelopeOversized).toBe(true)
  })
})
