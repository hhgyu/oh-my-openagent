// OpenCode 2 port of Native's goal extension on the engine's own code. registerGoalTools builds create_goal,
// update_goal and get_goal; this component only supplies what the engine reads from its session:
// - goalStoreRef: the calling OpenCode session (the tool context's sessionID), never a model-supplied id;
// - the todo gate: update_goal(complete) is refused, with the engine's message, while the last todowrite has open tasks;
// - goal accounting (accounting.ts) and the continuation loop (continuation.ts), first in the shared idle chain;
// - Native's goal status line -> the footer RPC, with the engine's goal status text;
// - Native's `/goal` -> `/omo:goal` (command.ts); the engine's texts naming `/goal` are rewritten to `/omo:goal`.
import type * as Plugin from "@opencode/plugin/promise/plugin"
import type { Registration } from "@opencode/plugin/promise/registration"
import { Error as ToolError, type Info, type Result, type ToolContext } from "@opencode/plugin/promise/tool"
import { createHash, randomUUID } from "node:crypto"
import { GOAL_CONTINUATION_METADATA_KEY, isOwnContinuation } from "../hooks/continuation-metadata"
import {
  attachIdleContinuation,
  IDLE_CONTINUATION_RANK,
  type IdleContinuationChain,
} from "../hooks/idle-continuation-chain"
import { rewriteCommandMentions } from "../commands/namespace"
import type { UlwLoopStatusRpc } from "../ulw-loop/status-rpc"
import { createGoalAccounting } from "./accounting"
import { registerGoalCommand } from "./command"
import { createGoalContinuation, type GoalTimers } from "./continuation"
import { pumpGoalEvents } from "./events"
import { loadGoalEngine, type EngineGoal, type EngineGoalTool, type EngineToolContext, type GoalEngine } from "./engine"
import { createRunRecords } from "./run-record"
import { lstatSync } from "node:fs"
import { join } from "node:path"
import { adoptLegacyGoal, findGoalStores, projectWorktrees, refuseLinkedGoalFiles } from "./legacy-adoption"
import { goalStoreDir, goalStoreRef, goalStoreRoot, isReservedGoalDirectory } from "./store-ref"
import { createTodoState } from "./todo-state"

export type { GoalTimers } from "./continuation"
export type GoalHost = Pick<Plugin.Context, "tool" | "session" | "event" | "location"> &
  Partial<Pick<Plugin.Context, "command" | "rpc">>

export interface GoalOptions {
  readonly engine?: () => Promise<GoalEngine>
  readonly home?: string
  readonly timers?: GoalTimers
  readonly idle?: IdleContinuationChain
  readonly footer?: UlwLoopStatusRpc
}

const GOAL_TOOL_NAMES = ["create_goal", "update_goal", "get_goal"] as const
const realTimers: GoalTimers = {
  set: (callback, ms) => setTimeout(() => void callback().catch(warn("goal continuation skipped")), ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}
const warn = (what: string) => (error: unknown) => console.warn(`[oh-my-openagent/v2] ${what}`, String(error))

// Only a missing `.git` means "not a git project"; any other probe failure keeps worktree adoption on, so it fails and
// retries instead of letting a new goal hide a legacy one.
function hasGit(root: string): boolean {
  try {
    lstatSync(join(root, ".git"))
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT"
  }
}

export async function registerGoal(host: GoalHost, options: GoalOptions = {}): Promise<() => Promise<void>> {
  const root = goalStoreRoot(host.location)
  goalStoreDir(root, options.home)
  const engine = await (options.engine ?? loadGoalEngine)()
  const todos = createTodoState()
  const runs = createRunRecords()
  const accounting = createGoalAccounting(engine.store)
  const registrations: Registration[] = []
  const stop = new AbortController()
  const ref = (sessionID: string) => goalStoreRef(root, sessionID, options.home)
  const adoptions = new Map<string, Promise<Error | undefined>>()
  // A canonical checkout inside the OmO home is never probed or asked for its worktrees.
  const gitProject =
    host.location.project !== undefined &&
    host.location.project.id !== "global" &&
    !isReservedGoalDirectory(root, options.home) &&
    hasGit(root)
  let stores: Promise<string[]> | undefined
  const legacyDirs = (): Promise<string[]> => {
    stores ??= (async () => {
      const roots = [host.location.directory, ...(gitProject ? await projectWorktrees(root) : [])]
      const direct = roots.flatMap((directory) => {
        try {
          return [goalStoreDir(directory, options.home)]
        } catch (error) {
          warn("legacy goal store skipped")(error)
          return []
        }
      })
      return [...direct, ...(await findGoalStores(roots, options.home, (message) => warn("legacy goal")(message)))]
    })().catch((error: unknown) => {
      stores = undefined
      throw error
    })
    return stores
  }
  // Reconciliation completes once per session; the link policy is checked on every store access after it.
  const prepare = async (sessionID: string): Promise<Error | undefined> => {
    const reconciled = await reconcile(sessionID)
    if (reconciled !== undefined) return reconciled
    try {
      refuseLinkedGoalFiles(ref(sessionID), options.home)
      return undefined
    } catch (error) {
      return error instanceof Error ? error : Error(String(error))
    }
  }
  const reconcile = (sessionID: string): Promise<Error | undefined> => {
    const existing = adoptions.get(sessionID)
    if (existing !== undefined) return existing
    const pending = (async () => {
      // The store ref is taken after discovery, so a directory replaced during the walk is judged as it is now.
      const dirs = await legacyDirs()
      await adoptLegacyGoal(engine.store, ref(sessionID), dirs, {
        ...(options.home !== undefined && { home: options.home }),
        warn: (message) => warn("legacy goal")(message),
      })
      return undefined
    })().catch((error: unknown) => {
      adoptions.delete(sessionID)
      warn("legacy goal not adopted")(error)
      return error instanceof Error ? error : Error(String(error))
    })
    adoptions.set(sessionID, pending)
    return pending
  }
  const context = (sessionID: string): EngineToolContext => ({
    ref: ref(sessionID),
    sessionManager: { getBranch: () => [] },
  })
  const statusText = (goal: EngineGoal | null) =>
    goal === null ? undefined : rewriteCommandMentions(engine.ui.goalStatusText(goal))
  const publish = (sessionID: string, goal: EngineGoal | null) =>
    options.footer?.publishGoal(sessionID, statusText(goal))
  options.footer?.readGoalsFrom(async (sessionID) => {
    if ((await prepare(sessionID)) !== undefined) return undefined
    return statusText(await engine.store.readGoal(ref(sessionID)))
  })

  const continuation = createGoalContinuation({
    engine,
    timers: options.timers ?? realTimers,
    ref,
    todoCounts: (sessionID) => todos.counts(sessionID),
    account: (sessionID) => accounting.account(ref(sessionID), "active"),
    ready: async (sessionID) => (await prepare(sessionID)) === undefined,
    changed: (sessionID, goal) => {
      if (goal) accounting.begin(goal)
      publish(sessionID, goal)
    },
    modelId: async (sessionID) => {
      const info = await host.session.get({ sessionID }).catch(() => undefined)
      return info?.model ? `${info.model.providerID}/${info.model.id}` : undefined
    },
    deliver: async (sessionID, text, count, signature, queued) => {
      // A status change resets the count, so a resumed goal can repeat an earlier count and signature.
      const nonce = queued ? `\0${randomUUID()}` : ""
      const digest = createHash("sha256").update(`${sessionID}\0${count}\0${signature}${nonce}`).digest("hex")
      await host.session.synthetic({
        sessionID,
        id: `msg_omo_goal_${digest.slice(0, 24)}`,
        text,
        delivery: "steer",
        resume: true,
        metadata: { [GOAL_CONTINUATION_METADATA_KEY]: String(count) },
      })
    },
  })

  const definitions: EngineGoalTool[] = []
  engine.registerGoalTools(
    { registerTool: (tool) => definitions.push(tool) },
    {
      goalStoreRef: (ctx) => ctx.ref,
      beginAgentGoalAccounting: accounting.begin,
      refreshGoalUi: (ctx, goal) => publish(ctx.ref.threadId, goal),
      accountCurrentAgentTurn: (ctx, mode) => accounting.account(ctx.ref, mode),
      markGoalBlockedThisTurn: () => {},
      markGoalCompletedThisTurn: accounting.completed,
    },
  )

  const toInfo = (definition: EngineGoalTool): Info => ({
    name: definition.name,
    description: definition.description,
    input: definition.parameters as Info["input"],
    options: { codemode: false },
    async execute(input: unknown, toolContext: ToolContext): Promise<Result> {
      const migration = await prepare(toolContext.sessionID)
      if (migration !== undefined)
        throw new ToolError({
          message: `The session's earlier goal could not be moved to the project goal store yet, so the goal tools are paused to avoid replacing it: ${migration.message}`,
        })
      const ctx = context(toolContext.sessionID)
      try {
        if (definition.name === "update_goal" && (input as { status?: unknown } | null)?.status === "complete") {
          const open = todos.openTasks(toolContext.sessionID)
          if (open.length > 0) throw Error(engine.openTodoCompletionError(open))
        }
        const result = await definition.execute(String(toolContext.id), input, toolContext.signal, undefined, ctx)
        publish(toolContext.sessionID, await engine.store.readGoal(ctx.ref))
        return {
          content: result.content.flatMap((part) =>
            part.type === "text" ? [{ type: "text", text: rewriteCommandMentions(part.text ?? "") }] : [],
          ),
          metadata: { goal: JSON.parse(JSON.stringify(result.details ?? null)) },
        } as Result
      } catch (error) {
        throw new ToolError({ message: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  try {
    const names = definitions.map((tool) => tool.name).sort()
    if (names.join() !== [...GOAL_TOOL_NAMES].sort().join())
      throw Error(`the senpi goal extension registered ${names.join(", ")}`)
    let collided: string | undefined
    registrations.push(
      await host.tool.transform((editor) => {
        // Never shadow another plugin's goal tool: the model would get two tools with one name.
        collided = editor.list().find((entry) => (GOAL_TOOL_NAMES as readonly string[]).includes(entry.name))?.name
        if (collided === undefined) for (const definition of definitions) editor.add(toInfo(definition))
      }),
    )
    if (collided !== undefined) {
      console.warn(`[oh-my-openagent/v2] another \`${collided}\` tool is registered; the Native goal tools stay off`)
    } else {
      registrations.push(
        await host.tool.hook("execute.after", (input) => {
          if (input.status === "completed") todos.observe(input.sessionID, input.tool, input.input)
          runs.tool(input.sessionID, {
            messageID: input.messageID,
            tool: input.tool,
            input: input.input,
            ...(input.status === "completed" ? { output: input.result.content } : { error: input.error.message }),
          })
        }),
      )
      registrations.push(
        await attachIdleContinuation(host.session, options.idle, IDLE_CONTINUATION_RANK.goal, async (input) => {
          if ((await prepare(input.sessionID)) !== undefined) return false
          const run = runs.take(input.sessionID)
          const goal = await accounting.account(ref(input.sessionID), "active")
          publish(input.sessionID, goal)
          return continuation.afterIdle(input.sessionID, goal, run, input.background)
        }),
      )
      registrations.push(
        await host.session.hook("prompt", async (input) => {
          if ((await prepare(input.sessionID)) !== undefined) return
          if (!isOwnContinuation(input.metadata)) await continuation.userPrompt(input.sessionID)
        }),
      )
      if (host.command !== undefined)
        registrations.push(
          ...(await registerGoalCommand(
            { command: host.command, ...(host.rpc && { rpc: host.rpc }) },
            { engine, accounting, continuation, ref, prepare, publish, warn },
          )),
        )
    }
  } catch (error) {
    for (const registration of registrations.reverse()) await registration.dispose().catch(() => {})
    throw error
  }

  const pump = pumpGoalEvents(host.event, stop.signal, {
    stepStarted: (sessionID) => continuation.stepStarted(sessionID),
    stepEnded: (sessionID, messageID, finish, tokens) => {
      runs.stepEnded(sessionID, messageID, finish)
      accounting.tokens(sessionID, tokens)
    },
    text: (sessionID, messageID, text) => runs.text(sessionID, messageID, text),
    executionStarted: (sessionID) => continuation.executionStarted(sessionID),
    executionEnded: (sessionID) => continuation.executionEnded(sessionID),
    interrupted: (sessionID, reason) =>
      continuation.interrupted(sessionID, reason).catch(warn("goal interrupt skipped")),
    deleted: (sessionID) => {
      adoptions.delete(sessionID)
      accounting.forget(sessionID)
      todos.forget(sessionID)
      runs.forget(sessionID)
      continuation.forget(sessionID)
    },
  }).catch((error: unknown) => {
    if (!stop.signal.aborted) warn("goal event stream stopped")(error)
  })

  return async () => {
    stop.abort()
    await pump
    continuation.dispose()
    accounting.clear()
    for (const registration of registrations.reverse()) await registration.dispose()
  }
}
