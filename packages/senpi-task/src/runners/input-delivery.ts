import { InputUncertainError, type InputEffects } from "./input-effects"
import { isBusyChildRejection, isCompactingRejection, type RpcStreamingBehavior } from "./rpc/delivery-semantics"

/** One queueing policy for identified inputs on either transport. A busy refusal is not an admission. */
export function createInputDelivery(input: {
  readonly effects: InputEffects
  readonly beginTurn: () => void
  readonly promptFailed: (error: unknown) => void
  /** Whether the child already holds the result of its last turn. */
  readonly turnSettled: () => boolean
}) {
  // A caller's own id travels with the input; a busy refusal admitted nothing, so its fallback keeps it.
  const prompt = async (
    message: string,
    streamingBehavior: RpcStreamingBehavior,
    clientMessageId?: string,
    asText?: boolean,
  ): Promise<void> => {
    const options = {
      ...(clientMessageId === undefined ? {} : { clientMessageId }),
      // A message from the parent is text for the child, never a command or template of its own.
      ...(asText === true ? { expandPromptTemplates: false as const } : {}),
    }
    try {
      await input.effects.send({ type: "prompt", message, streamingBehavior, ...options })
    } catch (error) {
      if (streamingBehavior === "followUp" || !isBusyChildRejection(error)) throw error
      await input.effects.send({ type: "prompt", message, streamingBehavior: "followUp", ...options })
    }
  }
  // A turn the child accepted, started on its own, or was found at after a restart runs until it settles, whatever
  // becomes of later messages.
  let accepted = false
  let runsSeen = 0
  const runPrompt = async (
    message: string,
    streamingBehavior: RpcStreamingBehavior = "steer",
    clientMessageId?: string,
    asText?: boolean,
  ): Promise<void> => {
    const working = accepted && !input.turnSettled()
    const runsBefore = runsSeen
    // A running turn is not begun anew: that would forget that it is being aborted.
    if (!working) input.beginTurn()
    try {
      await prompt(message, streamingBehavior, clientMessageId, asText)
      accepted = true
    } catch (error) {
      // Refused by a child at work, the message is lost to its sender alone: the turn ends with the child's own outcome.
      const owned = !working && runsSeen === runsBefore
      if (owned && !(error instanceof InputUncertainError)) input.promptFailed(error)
      throw error
    }
  }
  return {
    prompt,
    runPrompt,
    foundAtWork: (): void => {
      accepted = true
      runsSeen += 1
    },
    followUp: (message: string, clientMessageId?: string): Promise<void> =>
      runPrompt(message, "followUp", clientMessageId, true),
    // A prompt with steer behavior joins a running turn or starts one; the engine's `steer` command
    // only queues, which an idle child never reads. A settled result stays until the new run starts.
    async steer(message: string, clientMessageId?: string): Promise<void> {
      if (!accepted && !input.turnSettled()) input.beginTurn()
      try {
        await prompt(message, "steer", clientMessageId, true)
      } catch (error) {
        if (!isCompactingRejection(error)) throw error
        await input.effects.send({
          type: "steer",
          message,
          ...(clientMessageId === undefined ? {} : { clientMessageId }),
        })
      }
    },
  }
}
