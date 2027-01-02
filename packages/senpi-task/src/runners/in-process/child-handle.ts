import type {
  ChildCompletionPolicy,
  RunnerFailure,
  RunnerOutcome,
} from "@oh-my-opencode/orchestration-core/contracts/child-outcome"
import { log } from "@oh-my-opencode/utils"
import { randomUUID } from "node:crypto"
export type {
  ChildCompletionPolicy,
  RunnerFailureReason,
  RunnerFailure,
  RunnerOutcome,
} from "@oh-my-opencode/orchestration-core/contracts/child-outcome"
import type { AgentSession } from "@code-yeongyu/senpi"
import { reportedEffectiveModel, type CatalogModelIdentity, type EffectiveModel } from "../pinned-model-equivalence"

import type { NativeRunPause } from "../../pause/native-child-pause"
import type { InputIdentity } from "../types"
import { createInProcessRunPause, type EngineTurnWatch, type RunHoldSession } from "./native-run-pause"

/** How the engine settled a steer/follow-up: delivered to the running turn, or queued behind it. */
export type QueuedInputDisposition = Awaited<ReturnType<AgentSession["steer"]>>

// ChildHandle.steer settles with no value: the manager does not consume the engine disposition.
const ignoreQueuedInputDisposition = (_disposition: QueuedInputDisposition): void => undefined

export type ChildSessionEvent = {
  readonly type: string
  readonly message?: unknown
}

export type ChildSessionListener = (event: ChildSessionEvent) => void

/** The slice of senpi's ExtensionRunner that child teardown needs to run session_shutdown. */
export type ChildExtensionRunner = {
  hasHandlers(eventType: string): boolean
  emit(event: { readonly type: "session_shutdown"; readonly reason: "quit" }): Promise<unknown>
}

/**
 * senpi's prompt options the handle sends. `signal` cancels a prompt that is still in the engine's
 * preflight (waiting on session work or extension hooks): once the turn is admitted, the engine arms
 * ref'd turn-deadline timers that only that turn's own end disarms, so a turn admitted after the
 * child was torn down keeps the host process alive.
 */
export type ChildPromptOptions = Partial<InputIdentity> &
  Pick<EnginePromptOptions, "streamingBehavior" | "expandPromptTemplates" | "promptDisposition"> & {
    readonly signal?: AbortSignal
  }

type EnginePromptOptions = NonNullable<Parameters<AgentSession["prompt"]>[1]>
type MessageBehavior = NonNullable<EnginePromptOptions["streamingBehavior"]>
type PromptDisposition = Parameters<NonNullable<EnginePromptOptions["promptDisposition"]>>[0]

/**
 * Structural subset of senpi's AgentSession that the handle drives. The default seam returns a
 * live AgentSession; fakes implement only these members. `model` is what the session actually
 * started on, read by the runner's post-start pin check (#9722); fakes may omit it.
 */
export type ChildSession = RunHoldSession & {
  readonly sessionId: string
  readonly model?: CatalogModelIdentity
  readonly effectiveServiceTier?: string
  /** Absent on fakes; a live AgentSession reports the run and compaction it is in the middle of. */
  readonly isStreaming?: boolean
  readonly isCompacting?: boolean
  prompt(text: string, options?: ChildPromptOptions): Promise<void>
  steer(text: string, images?: undefined, options?: InputIdentity): Promise<QueuedInputDisposition>
  followUp(text: string, images?: undefined, options?: InputIdentity): Promise<QueuedInputDisposition>
  abort(): Promise<void>
  subscribe(listener: ChildSessionListener): () => void
  waitForSettledSessionWork?(): Promise<void>
  /** Absent on fakes: the engine's queue, by which an input of ours is taken back out of it. */
  getQueuedInputs?(): readonly { readonly queuedId: string; readonly clientMessageId?: string }[]
  changeQueuedInput?(queuedId: string, text: undefined): Promise<unknown>
  getLastAssistantText(): string | undefined
  /** Absent on fakes that load no extensions; a live AgentSession always has one. */
  readonly extensionRunner?: ChildExtensionRunner
  /** Absent on fakes; a live AgentSession stops a compaction in flight, its summary request included. */
  abortCompaction?(): void
  /** Absent on fakes; a live AgentSession resolves it once its shutdown-started work can no longer write. */
  whenToolChildClosed?(): Promise<void>
  dispose(): void
  /** Present on current SDKs: joins asynchronous dispatcher/tool-child disposal. */
  whenToolChildClosed?(): Promise<void>
}

export type ChildHandle = {
  readonly task_id: string
  readonly sessionId: string
  readonly runPause?: NativeRunPause
  /** The model the child session is ACTUALLY on, read live - the post-start record's source (#9722). */
  effectiveModel(): EffectiveModel | undefined
  steer(text: string, identity?: InputIdentity): Promise<void>
  followUp(text: string, identity?: InputIdentity): Promise<void>
  abort(): Promise<void>
  subscribe(listener: ChildSessionListener): () => void
  waitForIdle(): Promise<RunnerOutcome>
  lastAssistantText(): string | undefined
  dispose(): Promise<void> | void
}

export type CreateChildHandleInput = {
  readonly taskId: string
  readonly session: ChildSession
  readonly promptText: string
  readonly completion?: ChildCompletionPolicy
}

export type CreateRestoredChildHandleInput = {
  readonly taskId: string
  readonly session: ChildSession
  readonly completion?: ChildCompletionPolicy
}

// Per-turn facts observed from the session's event stream. senpi surfaces provider/stream failures
// as an assistant message with stopReason "error"/"aborted" + errorMessage while prompt() resolves
// cleanly, so the turn outcome must be derived from what the turn actually EMITTED, never assumed
// from prompt() resolution alone (the silent-empty-completion bug).
type TurnObservation = {
  text: string | undefined
  stopReason: string | undefined
  errorMessage: string | undefined
  provider: string | undefined
  model: string | undefined
  baseline: string | undefined
  /** A run started since this turn was armed, and the waiter for its end. */
  ran: boolean
  onRunEnd: (() => void) | undefined
}

function observeTurnEvent(observation: TurnObservation, event: ChildSessionEvent): void {
  if (event.type === "agent_start") observation.ran = true
  if (event.type === "agent_end") observation.onRunEnd?.()
  if (event.type !== "message_end") return
  const message = event.message
  if (!isRecord(message) || message.role !== "assistant") return
  const text = assistantText(message)
  if (text !== undefined) observation.text = text
  observation.stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined
  observation.errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : undefined
  observation.provider = typeof message.provider === "string" ? message.provider : undefined
  observation.model = typeof message.model === "string" ? message.model : undefined
}

function assistantText(message: Record<string, unknown>): string | undefined {
  if (!Array.isArray(message.content)) return undefined
  const text = message.content
    .filter((part: unknown): part is { readonly type: "text"; readonly text: string } => isTextPart(part))
    .map((part) => part.text)
    .join("")
  return text.length > 0 ? text : undefined
}

function isTextPart(part: unknown): part is { readonly type: "text"; readonly text: string } {
  return isRecord(part) && part.type === "text" && typeof part.text === "string"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Derive the settled turn's outcome from what it emitted. The session-level getLastAssistantText()
// is only trusted when it CHANGED during this turn (baseline diff): on a revive, the previous run's
// text must never masquerade as a fresh completion.
function turnOutcome(
  session: ChildSession,
  observation: TurnObservation,
  completion: ChildCompletionPolicy,
): RunnerOutcome {
  const provenance =
    observation.provider !== undefined && observation.model !== undefined
      ? { model: `${observation.provider}/${observation.model}` }
      : {}
  if (observation.stopReason === "error" || observation.stopReason === "aborted") {
    return {
      status: "error",
      ...provenance,
      failure: {
        kind: "child-turn-failed",
        message: observation.errorMessage ?? `child turn ended with stopReason "${observation.stopReason}"`,
      },
    }
  }
  if (observation.text !== undefined) return { status: "completed", finalResponse: observation.text, ...provenance }
  const final = session.getLastAssistantText()
  if (final !== undefined && final.length > 0 && final !== observation.baseline) {
    return { status: "completed", finalResponse: final, ...provenance }
  }
  if (completion === "turn") return { status: "completed", finalResponse: "", ...provenance }
  return {
    status: "error",
    ...provenance,
    failure: {
      kind: "child-turn-failed",
      message: observation.errorMessage ?? "child turn produced no assistant output",
    },
  }
}

// A prompt turn is a TRACKED async op: the promise is created and its rejection handled at the
// call site, so steering can happen WHILE it runs and no rejection ever escapes. The same routine
// drives the initial prompt and every later message to an idle resident session.
// `idle` is set for a message to a child running no turn: input that ran nothing keeps the result it already holds,
// and a refusal goes to the message's sender.
async function runTurn(
  session: ChildSession,
  text: string,
  isAborted: () => boolean,
  observation: TurnObservation,
  completion: ChildCompletionPolicy,
  options: ChildPromptOptions & { readonly signal: AbortSignal },
  enter: ChildSession["prompt"],
  joined: (signal: AbortSignal) => Promise<void>,
  idle?: { readonly settledBefore: Promise<RunnerOutcome>; refuse(error: unknown): void },
): Promise<RunnerOutcome> {
  let disposition: PromptDisposition | undefined
  const runEnded = Promise.withResolvers<undefined>()
  const stopped = Promise.withResolvers<undefined>()
  const endRun = (): void => runEnded.resolve(undefined)
  options.signal.addEventListener(
    "abort",
    () => {
      endRun()
      stopped.resolve(undefined)
    },
    { once: true },
  )
  observation.onRunEnd = endRun
  try {
    const prompted = enter(text, {
      ...options,
      promptDisposition: (next) => {
        disposition = next
        options.promptDisposition?.(next)
      },
    })
    // A message an input handler holds forever must not hold the end of a stopped turn.
    await (options.streamingBehavior === undefined ? prompted : Promise.race([prompted, stopped.promise]))
    // Queued: the input joined a run the engine was already starting, so that run ends this turn.
    if (disposition === "queued") await runEnded.promise
    await joined(options.signal)
  } catch (error) {
    if (isAborted()) return { status: "cancelled" }
    if (idle !== undefined && disposition === undefined && !observation.ran) {
      idle.refuse(error)
      return idle.settledBefore
    }
    if (error instanceof Error) {
      return {
        status: "error",
        failure: { kind: "child-prompt-failed", message: error.message, cause: error },
      }
    }
    const message = String(error)
    return {
      status: "error",
      failure: { kind: "child-prompt-failed", message, cause: error },
    }
  }
  if (isAborted()) return { status: "cancelled" }
  if (idle !== undefined && disposition === "handled" && !observation.ran) return idle.settledBefore
  return turnOutcome(session, observation, completion)
}

// The outcome a restored handle owes waitForIdle() before any follow-up starts a turn: the
// transcript's last assistant text is the honest drain for a child whose completion never reached
// its record (crash between turn end and transition). No text means nothing durable was produced.
function settledSessionOutcome(session: ChildSession, completion: ChildCompletionPolicy): RunnerOutcome {
  const final = session.getLastAssistantText()
  if (final !== undefined && final.length > 0) return { status: "completed", finalResponse: final }
  if (completion === "turn") return { status: "completed", finalResponse: "" }
  return {
    status: "error",
    failure: { kind: "child-turn-failed", message: "restored session has no assistant output" },
  }
}

type TrackedChildHandle = {
  readonly handle: ChildHandle
  beginTurn(text: string, identity?: InputIdentity): void
}

function createTrackedChildHandle(
  taskId: string,
  session: ChildSession,
  completion: ChildCompletionPolicy = "final-text",
): TrackedChildHandle {
  let aborted = false
  let disposal: Promise<void> | undefined
  let turnActive = false
  let promptCancel = new AbortController()
  const cancelTurn = (): void => {
    aborted = true
    promptCancel.abort()
  }
  // Seeded for the restored case; createChildHandle's beginTurn replaces it immediately.
  let running: Promise<RunnerOutcome> = Promise.resolve(settledSessionOutcome(session, completion))
  const observation: TurnObservation = {
    text: undefined,
    stopReason: undefined,
    errorMessage: undefined,
    baseline: undefined,
    provider: undefined,
    model: undefined,
    ran: false,
    onRunEnd: undefined,
  }
  const unsubscribeObserver = session.subscribe((event) => observeTurnEvent(observation, event))

  // Input on its way into the engine, until the engine has queued it or the run it started has ended. A run can end
  // before its input handlers do, so a turn's outcome is read only once that input has settled.
  const joining = new Set<Promise<void>>()
  // An input handler or a compaction that hangs must not hold the end of a stopped turn.
  const untilStopped = (work: Promise<void> | undefined, signal: AbortSignal): Promise<void> => {
    const stopped = Promise.withResolvers<undefined>()
    const stop = (): void => stopped.resolve(undefined)
    if (signal.aborted) stop()
    else signal.addEventListener("abort", stop, { once: true })
    return Promise.race([work, stopped.promise])
  }

  const joined = async (signal: AbortSignal): Promise<void> => {
    while (joining.size > 0 && !signal.aborted) {
      await Promise.allSettled(joining)
      // Input the engine queued on an idle session runs as session work after prompt() has returned.
      await untilStopped(session.waitForSettledSessionWork?.(), signal)
    }
  }

  const hold = (work: Promise<void>, signal: AbortSignal): void => {
    const settled = untilStopped(work, signal)
    joining.add(settled)
    const leave = (): boolean => joining.delete(settled)
    void settled.then(leave, leave)
  }

  const prompt: ChildSession["prompt"] = (text, options) => session.prompt(text, options)
  // Our inputs the engine queued during a compaction. A stopped turn takes them back out, or the next turn would
  // run them as its own; what someone else queued stays.
  const queuedByUs = new Set<string>()
  const withdraw = async (clientMessageId: string): Promise<void> => {
    queuedByUs.delete(clientMessageId)
    const input = session.getQueuedInputs?.().find((entry) => entry.clientMessageId === clientMessageId)
    if (input === undefined) return
    try {
      await session.changeQueuedInput?.(input.queuedId, undefined)
    } catch (error) {
      log("senpi-task queued input withdrawal failed", { taskId, error: String(error) })
    }
  }
  // While the engine compacts, prompt() is refused and the engine runs what is queued when the compaction ends.
  // That run is its own work: the turn lasts until it has settled.
  const queueForEngine = (behavior: MessageBehavior, identity?: InputIdentity): ChildSession["prompt"] => {
    return (text, options) => {
      const signal = options?.signal
      const queue = behavior === "steer" ? session.steer : session.followUp
      const own = identity ?? { clientMessageId: randomUUID() }
      const queued = queue.call(session, text, undefined, own).then(async (disposition) => {
        ignoreQueuedInputDisposition(disposition)
        const held = new Set(session.getQueuedInputs?.().map((entry) => entry.clientMessageId))
        for (const used of queuedByUs) if (!held.has(used)) queuedByUs.delete(used)
        queuedByUs.add(own.clientMessageId)
        // Stopped while an input handler still held it: abort() had nothing to withdraw yet.
        if (signal?.aborted) await withdraw(own.clientMessageId)
      })
      if (signal)
        hold(
          queued.then(() => session.waitForSettledSessionWork?.()),
          signal,
        )
      // "handled": no run is owed to this call, so only a run the engine starts replaces the settled result.
      return queued.then(() => options?.promptDisposition?.("handled"))
    }
  }

  // waitForIdle() always returns the CURRENT turn, so a later message re-arms it to the new turn
  // instead of a stale resolved one.
  const track = (turn: Promise<RunnerOutcome>): void => {
    running = turn
    turnActive = true
    const settled = (): void => {
      if (running === turn) turnActive = false
    }
    void turn.then(settled, settled)
  }

  /** Resolves once the session has accepted the text, or the turn it started has already ended. */
  const beginTurn = (
    text: string,
    identity?: InputIdentity,
    behavior?: MessageBehavior,
    enter = prompt,
  ): Promise<unknown> => {
    aborted = false
    observation.text = undefined
    observation.stopReason = undefined
    observation.errorMessage = undefined
    observation.provider = undefined
    observation.model = undefined
    observation.baseline = session.getLastAssistantText()
    observation.ran = false
    promptCancel = new AbortController()
    // A message from the parent is text for the child, never a command or template of its own.
    const message = behavior === undefined ? undefined : { streamingBehavior: behavior, expandPromptTemplates: false }
    const admitted = Promise.withResolvers<undefined>()
    const promptDisposition = (): void => admitted.resolve(undefined)
    const options = { ...identity, ...message, signal: promptCancel.signal, promptDisposition }
    const idle = message === undefined ? undefined : { settledBefore: running, refuse: admitted.reject }
    const turn = runTurn(session, text, () => aborted, observation, completion, options, enter, joined, idle)
    track(turn)
    return Promise.race([admitted.promise, turn])
  }

  // The sender of a message an input handler still holds is answered as soon as the child is stopped.
  const unlessStopped = (accepted: Promise<unknown>): Promise<void> => {
    const { signal } = promptCancel
    const answer = Promise.withResolvers<undefined>()
    const refuse = (): void =>
      answer.reject(new DOMException("The task was stopped before it read this message.", "AbortError"))
    signal.addEventListener("abort", refuse, { once: true })
    void accepted
      .then(() => answer.resolve(undefined), answer.reject)
      .finally(() => signal.removeEventListener("abort", refuse))
    return answer.promise
  }

  // The engine queues input only after its input handlers, and the run can end meanwhile. steer() and followUp() would
  // leave it in a queue an idle session never reads; prompt() with streamingBehavior starts a run for it instead.
  const join = (text: string, behavior: MessageBehavior, identity?: InputIdentity): Promise<void> => {
    const admitted = Promise.withResolvers<undefined>()
    const { signal } = promptCancel
    const call = session.prompt(text, {
      ...identity,
      signal,
      streamingBehavior: behavior,
      expandPromptTemplates: false,
      promptDisposition: () => admitted.resolve(undefined),
    })
    void call.then(() => admitted.resolve(undefined), admitted.reject)
    hold(call, signal)
    return admitted.promise
  }

  // Every message reaches a turn: queued into a run in progress, or starting one on an idle child.
  const deliver = async (text: string, behavior: MessageBehavior, identity?: InputIdentity): Promise<void> => {
    if (session.isCompacting === true) {
      const enter = queueForEngine(behavior, identity)
      // beginTurn arms a fresh stop signal, so it must run before unlessStopped reads it.
      return unlessStopped(
        turnActive ? enter(text, { signal: promptCancel.signal }) : beginTurn(text, identity, behavior, enter),
      )
    }
    // beginTurn arms a fresh stop signal, so it must run before unlessStopped reads it.
    const accepted = turnActive ? join(text, behavior, identity) : beginTurn(text, identity, behavior)
    return unlessStopped(accepted)
  }

  // The engine starts a resumed turn itself: observe it from its agent_start to its agent_end.
  const watchEngineTurn = (): EngineTurnWatch => {
    const settled = Promise.withResolvers<RunnerOutcome>()
    let started = false
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "agent_start" && !started) {
        started = true
        aborted = false
        turnActive = true
        // An earlier stopped turn leaves its signal aborted; this one is not stopped.
        if (promptCancel.signal.aborted) promptCancel = new AbortController()
        observation.text = undefined
        observation.stopReason = undefined
        observation.errorMessage = undefined
        observation.provider = undefined
        observation.model = undefined
        observation.baseline = session.getLastAssistantText()
        running = settled.promise
      } else if (event.type === "agent_end" && started) {
        unsubscribe()
        settled.resolve(
          joined(promptCancel.signal).then(() => {
            turnActive = false
            return aborted ? { status: "cancelled" } : turnOutcome(session, observation, completion)
          }),
        )
      }
    })
    return { outcome: settled.promise, cancel: unsubscribe }
  }
  const runPause = createInProcessRunPause(session, watchEngineTurn)

  const handle: ChildHandle = {
    task_id: taskId,
    sessionId: session.sessionId,
    ...(runPause === undefined ? {} : { runPause }),
    effectiveModel: () => reportedEffectiveModel(session.model, session.effectiveServiceTier),
    steer: (text, identity) => deliver(text, "steer", identity),
    followUp: (text, identity) => deliver(text, "followUp", identity),
    abort: async () => {
      cancelTurn()
      // Before session.abort(), which ends the compaction that would run what is still queued.
      await Promise.all([...queuedByUs].map(withdraw))
      await session.abort()
    },
    subscribe: (listener) => session.subscribe(listener),
    waitForIdle: () => running,
    lastAssistantText: () => session.getLastAssistantText(),
    dispose: () => {
      if (disposal) return disposal
      // Reserve before synchronous observer removal: reentrant callers join this same work.
      const closing = Promise.withResolvers<void>()
      disposal = closing.promise
      try {
        cancelTurn()
        unsubscribeObserver()
        void shutDownChildSession(session).then(closing.resolve, closing.reject)
      } catch (error) {
        closing.reject(error)
      }
      return disposal
    },
  }
  return { handle, beginTurn: (text, identity) => void beginTurn(text, identity) }
}

export function createChildHandle(input: CreateChildHandleInput): ChildHandle {
  const staged = createStagedChildHandle(input)
  staged.begin()
  return staged.handle
}

// A created child whose first prompt has not been sent: the launch decides, after creation, whether
// to begin that turn or hold the prompt for the run's Resume.
export function createStagedChildHandle(input: CreateChildHandleInput): {
  readonly handle: ChildHandle
  begin(): void
} {
  const tracked = createTrackedChildHandle(input.taskId, input.session, input.completion)
  return { handle: tracked.handle, begin: () => tracked.beginTurn(input.promptText) }
}

// A restored child is rebuilt from its persisted transcript: the original prompt is NEVER
// replayed. The handle restores IDLE - its first followUp() starts a fresh tracked turn exactly
// like a resident revival (any continuation nudge is manager-owned, todo 12, never the runner's).
export function createRestoredChildHandle(input: CreateRestoredChildHandleInput): ChildHandle {
  return createTrackedChildHandle(input.taskId, input.session, input.completion).handle
}

// The pre-admission counterpart of rpc/start-cleanup.ts: when handle construction itself throws,
// the session that createSession() already opened belongs to nobody - no handle exists, so neither
// the manager nor the lifecycle destruction port can ever reach it. Discarding it here keeps that
// teardown inside the handle-definition module that owns dispose delegation, so the single-writer
// rule still holds: lifecycle remains the only INVOKER for admitted handles.
export async function discardUnstartedChildSession(session: ChildSession): Promise<void> {
  await shutDownChildSession(session)
}

// #9413: a bare dispose() never emits session_shutdown; only senpi's AgentSessionRuntime does. An
// in-process child loads the builtin extensions, and codemode closes its per-session bridge server
// (like every other shutdown-scoped resource) only on session_shutdown, so without this the child
// leaks a listening socket that keeps `omo -p` alive. The runner applies the host's per-handler
// shutdown budget, so a hung handler cannot hold teardown, and dispose() runs either way.
async function shutDownChildSession(session: ChildSession): Promise<void> {
  let shutdownFailure: { error: unknown } | undefined
  try {
    const runner = session.extensionRunner
    if (runner?.hasHandlers("session_shutdown") === true)
      await runner.emit({ type: "session_shutdown", reason: "quit" })
  } catch (error) {
    shutdownFailure = { error }
  }
  // A synchronous dispose error retains the original finally precedence over shutdown.
  session.dispose()
  try {
    const join = session.whenToolChildClosed
    if (join !== undefined) await join.call(session)
  } catch (error) {
    if (shutdownFailure)
      throw new AggregateError([shutdownFailure.error, error], "Child shutdown and tool close failed", {
        cause: shutdownFailure.error,
      })
    throw error
  }
  if (shutdownFailure) throw shutdownFailure.error
}
