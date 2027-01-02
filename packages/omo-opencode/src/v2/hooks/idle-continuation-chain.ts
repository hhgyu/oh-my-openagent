// One settle, at most one continuation, in Native's precedence. On Senpi the goal continuation is queued on
// `agent_end` and a run continued that way never emits `agent_settled` (senpi `core/agent-session.js`
// `_emitAgentSettled`), where omo-senpi's ulw-execute and ulw-loop decide; ulw-loop also skips while boulder work is
// continuable. OpenCode 2 runs every `experimental.idle` hook on the same edge, so the components share ONE hook that
// asks them in that order and stops at the first that admitted a continuation.
import type { Registration } from "@opencode/plugin/promise/registration"
import type { SessionIdle } from "@opencode/plugin/promise/session"

export const IDLE_CONTINUATION_RANK = { goal: 0, ulwExecute: 1, ulwLoop: 2 } as const

/** Resolves true when it admitted a continuation for this settle. */
export type IdleContinuation = (input: SessionIdle) => Promise<boolean>

/** Runs on every settle, also when a higher rank takes it, so per-turn state never outlives its turn. */
export type IdleTurnEnd = (input: SessionIdle) => void

export interface IdleHookPort {
  hook(name: "experimental.idle", callback: (input: SessionIdle) => Promise<void>): Promise<Registration>
}

export interface IdleContinuationChain {
  add(rank: number, continuation: IdleContinuation, turnEnded?: IdleTurnEnd): Registration
  register(session: IdleHookPort): Promise<Registration>
}

export function createIdleContinuationChain(): IdleContinuationChain {
  const entries: {
    readonly rank: number
    readonly continuation: IdleContinuation
    readonly turnEnded?: IdleTurnEnd
  }[] = []
  return {
    add(rank, continuation, turnEnded) {
      const entry = { rank, continuation, turnEnded }
      entries.push(entry)
      entries.sort((left, right) => left.rank - right.rank)
      return {
        dispose: async () => {
          const index = entries.indexOf(entry)
          if (index >= 0) entries.splice(index, 1)
        },
      }
    },
    register(session) {
      return session.hook("experimental.idle", async (input) => {
        const settled = [...entries]
        for (const { turnEnded } of settled) turnEnded?.(input)
        for (const { continuation } of settled) if (await continuation(input)) return
      })
    },
  }
}

export function attachIdleContinuation(
  session: IdleHookPort,
  chain: IdleContinuationChain | undefined,
  rank: number,
  continuation: IdleContinuation,
  turnEnded?: IdleTurnEnd,
): Promise<Registration> {
  if (chain) return Promise.resolve(chain.add(rank, continuation, turnEnded))
  return session.hook("experimental.idle", async (input) => {
    turnEnded?.(input)
    await continuation(input)
  })
}
