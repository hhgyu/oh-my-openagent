/** The engine's `Target::parse` key: `desktop` and the `active` and `all` displays in any case, a display id trimmed. */
function targetKey(target: string): string {
  if (target.toLowerCase() === "desktop") return "desktop"
  if (!target.startsWith("display:")) return target
  const selector = target.slice("display:".length).trim()
  const named = selector.toLowerCase()
  if (named === "" || named === "active") return "display:active"
  return named === "all" ? "display:all" : `display:${selector}`
}

interface TargetFrame {
  /** Full screenshots sent so far. */
  readonly sent: number
  /** How many of them have not answered. */
  readonly open: number
  /** The id of the last one sent; absent until it answered, and when another one was open while it was sent. */
  readonly frameId?: string | undefined
}

/**
 * The full screenshot each target's input is mapped through when it names none. Requests
 * that overlap may reach the engine, and be answered, in another order than they were made, so a frame is named only
 * for input that no screenshot of its target overlapped.
 */
export class LatestFrames {
  readonly #targets = new Map<string, TargetFrame>()

  /** A full screenshot of `target` is being sent; call the result with its frame id, or with nothing if it failed. */
  capture(target: string): (frameId?: string) => void {
    const key = targetKey(target)
    const before = this.#of(key)
    const sent = before.sent + 1
    this.#targets.set(key, { sent, open: before.open + 1 })
    return (frameId) => {
      const now = this.#of(key)
      const alone = before.open === 0 && now.sent === sent
      this.#targets.set(key, { sent: now.sent, open: now.open - 1, frameId: alone ? frameId : undefined })
    }
  }

  /** Input for `target` is being sent; once it was accepted the result names its screenshot, or nothing if unsure. */
  input(target: string): () => string | undefined {
    const key = targetKey(target)
    const { sent, frameId } = this.#of(key)
    return () => (this.#of(key).sent === sent ? frameId : undefined)
  }

  #of(key: string): TargetFrame {
    return this.#targets.get(key) ?? { sent: 0, open: 0 }
  }
}
