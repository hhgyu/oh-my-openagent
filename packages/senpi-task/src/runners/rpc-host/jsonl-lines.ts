import { StringDecoder } from "node:string_decoder"

/**
 * Strict LF framing of a JSONL byte stream (senpi docs/rpc.md "Framing"): only `\n` ends a record, a trailing `\r` is
 * dropped, blank lines are skipped, and a multi-byte character split across chunks is decoded whole. Each call takes
 * the next chunk and returns the lines it completed; an unterminated tail waits for the next chunk. Only the new text
 * is searched for `\n`, so a record costs time in proportion to its size however many chunks carry it.
 */
export function createJsonlLines(): (chunk: string | Uint8Array) => string[] {
  const decoder = new StringDecoder("utf8")
  let tail = ""
  return (chunk) => {
    const text =
      typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    const lines: string[] = []
    let start = 0
    for (let newline = text.indexOf("\n"); newline >= 0; newline = text.indexOf("\n", start)) {
      const raw = tail + text.slice(start, newline)
      tail = ""
      start = newline + 1
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
      if (line.trim() !== "") lines.push(line)
    }
    tail += text.slice(start)
    return lines
  }
}

/**
 * `createJsonlLines` handing each line to `dispatch`. A dispatch that throws still gets its error to the caller; the
 * lines after it in that chunk are kept and dispatched with the next one.
 */
export function createJsonlDispatch(dispatch: (line: string) => void): (chunk: string | Uint8Array) => void {
  const lines = createJsonlLines()
  let unhandled: string[] = []
  return (chunk) => {
    const received = [...unhandled, ...lines(chunk)]
    let handled = 0
    try {
      for (const line of received) {
        handled += 1
        dispatch(line)
      }
    } finally {
      unhandled = received.slice(handled)
    }
  }
}
