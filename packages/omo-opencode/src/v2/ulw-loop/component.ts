// OpenCode 2 port of the omo-senpi `ulw-loop` component, on the same shared continuation policy:
// - Senpi `agent_end` + `agent_settled` -> `experimental.idle`, which the host runs only after successful model work
//   with no pending input (never after an interrupt, failure or control-only turn), so Senpi's terminal-outcome gate
//   is the host's own. An active, changed, uncapped loop status admits one hidden steer continuation there, which
//   runs in the same execution; its id is derived from the status it answers, so a repeated edge cannot duplicate it.
// - Senpi `tool_result` -> the `execute.after` hook, which also tells the policy whether the turn did work.
// - Senpi `input` while streaming -> the `prompt` hook while this session's execution runs: appends the reminder.
// - Senpi footer status -> the `omo.ulw-loop` RPC the TUI footer reads.
// Loop reads are keyed by the host's own session id, the same scope the eval SDK binds from PI_SESSION_ID.
import type * as Plugin from "@opencode/plugin/promise/plugin"
import type { Registration } from "@opencode/plugin/promise/registration"
import type { SessionIdle, SessionPrompt } from "@opencode/plugin/promise/session"
import { readHostLoopStatus } from "@oh-my-opencode/omo-codex/ulw-loop-session-sdk/host-status"
import {
  createLoopContinuationState,
  ULW_LOOP_CONTINUATION_PROMPT,
  ULW_LOOP_STALE_STOP_NOTICE,
  ULW_LOOP_STEERING_REMINDER,
  type ClassifiedLoopStatus,
  type LoopContinuationState,
  type LoopStatus,
} from "@oh-my-opencode/omo-codex/ulw-loop-session-sdk/loop-continuation"
import { createHash } from "node:crypto"
import { isOwnContinuation, ULW_LOOP_CONTINUATION_METADATA_KEY } from "../hooks/continuation-metadata"
import {
  attachIdleContinuation,
  IDLE_CONTINUATION_RANK,
  type IdleContinuationChain,
} from "../hooks/idle-continuation-chain"
import { locateStagedSkillFile, registerStagedSkill } from "../skills/staged-skill"
import { loopProgress } from "./progress"
import { createUlwLoopStatusRpc, type UlwLoopStatusRpc } from "./status-rpc"

export type UlwLoopHost = Pick<Plugin.Context, "session" | "tool" | "rpc" | "skill" | "location" | "event">

export interface UlwLoopOptions {
  readonly readStatus?: (cwd: string, sessionID: string) => Promise<ClassifiedLoopStatus>
  /** The staged SKILL.md, by default the copy next to this bundle; `null` registers no skill. */
  readonly skillFile?: string | null
  /** Native defers to the ulw-execute continuation while the session has continuable boulder work. */
  readonly deferTo?: (sessionID: string) => boolean
  readonly idle?: IdleContinuationChain
  /** A footer status RPC another owner registered and closes (shared with the goal component). */
  readonly footer?: UlwLoopStatusRpc
}

const EXECUTION_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
] as const
const LOG = "[oh-my-openagent/v2] ulw-loop"

export async function registerUlwLoop(host: UlwLoopHost, options: UlwLoopOptions = {}): Promise<() => Promise<void>> {
  const cwd = host.location.directory
  const readStatus = options.readStatus ?? readHostLoopStatus
  const sessions = new Map<string, { continuation: LoopContinuationState; running: boolean; settledWorked: boolean }>()
  const ownsFooter = options.footer === undefined
  const footer = options.footer ?? createUlwLoopStatusRpc()
  const registrations: Registration[] = []
  const stop = new AbortController()
  const stateOf = (sessionID: string) => {
    let state = sessions.get(sessionID)
    if (!state)
      sessions.set(
        sessionID,
        (state = { continuation: createLoopContinuationState(), running: false, settledWorked: false }),
      )
    return state
  }

  async function read(sessionID: string): Promise<LoopStatus | undefined> {
    try {
      const { status, ignored } = await readStatus(cwd, sessionID)
      if (ignored && !(ignored.reason === "non-zero-exit" && ignored.errorCode === "ULW_LOOP_PLAN_MISSING"))
        console.warn(`${LOG} status ignored`, ignored)
      footer.publish(sessionID, status.active, status.active ? loopProgress(status) : undefined)
      return status
    } catch (error) {
      console.warn(`${LOG} status ignored`, { reason: "read-status-failed", error: String(error) })
      return undefined
    }
  }

  function onTurnEnd(input: SessionIdle): void {
    const state = stateOf(input.sessionID)
    state.settledWorked = state.continuation.takeWorked()
  }

  async function onIdle(input: SessionIdle): Promise<boolean> {
    const state = stateOf(input.sessionID)
    state.running = false
    if (state.continuation.capReached()) return false
    if (options.deferTo?.(input.sessionID) === true) return false
    const status = await read(input.sessionID)
    if (status === undefined) return false
    const decision = state.continuation.decide(status, state.settledWorked)
    if (!decision.continue) {
      if (decision.tell === true) footer.notify(input.sessionID, ULW_LOOP_STALE_STOP_NOTICE)
      return false
    }
    const digest = createHash("sha256").update(`${input.sessionID}\0${decision.count}\0${status.raw}`).digest("hex")
    await host.session.synthetic({
      sessionID: input.sessionID,
      id: `msg_omo_ulw_${digest.slice(0, 24)}`,
      text: ULW_LOOP_CONTINUATION_PROMPT,
      delivery: "steer",
      resume: true,
      metadata: { [ULW_LOOP_CONTINUATION_METADATA_KEY]: String(decision.count) },
    })
    return true
  }

  async function onPrompt(input: SessionPrompt): Promise<void> {
    if (isOwnContinuation(input.metadata)) return
    const state = stateOf(input.sessionID)
    state.continuation.reset()
    if (!state.running) return
    const status = await read(input.sessionID)
    if (status?.active) input.prompt.text = `${input.prompt.text}\n\n${ULW_LOOP_STEERING_REMINDER}`
  }

  async function trackExecutions(): Promise<void> {
    for await (const event of host.event.subscribe({ types: [...EXECUTION_EVENTS], signal: stop.signal })) {
      if (event.type === "session.deleted") {
        sessions.delete(event.data.sessionID)
        footer.forget(event.data.sessionID)
        continue
      }
      const state = stateOf(event.data.sessionID)
      state.running = event.type === "session.execution.started"
      // A failed or interrupted execution never reaches the idle hook; its work ends with it.
      if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted")
        state.continuation.takeWorked()
    }
  }

  try {
    const skillFile = options.skillFile === undefined ? locateStagedSkillFile("ulw-loop") : options.skillFile
    const skill = skillFile === null ? undefined : await registerStagedSkill(host.skill, "ulw-loop", skillFile)
    if (skill) registrations.push(skill)
    if (ownsFooter) registrations.push(await footer.register(host.rpc))
    registrations.push(
      await attachIdleContinuation(host.session, options.idle, IDLE_CONTINUATION_RANK.ulwLoop, onIdle, onTurnEnd),
    )
    registrations.push(await host.session.hook("prompt", onPrompt))
    registrations.push(
      await host.tool.hook("execute.after", async (input) => {
        stateOf(input.sessionID).continuation.recordToolCall({
          tool: input.tool,
          failed: input.status === "error",
          input: input.input,
          details: input.status === "completed" ? input.result.metadata?.["nativeEval"] : undefined,
        })
        if (input.tool === "eval") await read(input.sessionID)
      }),
    )
  } catch (error) {
    for (const registration of registrations.reverse()) await registration.dispose().catch(() => {})
    throw error
  }
  const pump = trackExecutions().catch((error: unknown) => {
    if (!stop.signal.aborted) console.warn(`${LOG} execution tracking stopped`, String(error))
  })

  return async () => {
    stop.abort()
    await pump
    if (ownsFooter) footer.close()
    sessions.clear()
    for (const registration of registrations.reverse()) await registration.dispose()
  }
}
