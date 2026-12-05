import * as Plugin from "@opencode/plugin/promise/plugin"
import type * as EffectPlugin from "@opencode/plugin/effect/plugin"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Effect, type Scope } from "effect"
import type { Rpc } from "@opencode/plugin"
import { z } from "zod"
import { registerAgentModelPrompts, registerAgents } from "./agents"
import { createMutationRuntime } from "./hooks/runtime"
import { registerGitMasterReadHook } from "./hooks/git-master"
import { registerCommentChecker } from "./hooks/comment-checker"
import { registerQuestionGates } from "./hooks/question-gates"
import { registerTodoFanoutReminder } from "./hooks/todo-fanout-reminder"
import { registerUltrawork } from "./hooks/ultrawork"
import { createIdleContinuationChain } from "./hooks/idle-continuation-chain"
import { createUlwLoopStatusRpc } from "./ulw-loop/status-rpc"
import { loadRuntimeConfig } from "./config/runtime"
import { acquireEffectSessionBackendApi } from "./host/effect-session-backend-api"
// Type-only: the component modules load SQLite-backed journals, so they are imported only when enabled.
import type { NativeTaskEffectOwners } from "./orchestration/native-task/component"

export const PLUGIN_ID = "oh-my-openagent"
export const BOOTSTRAP_STAGE = "bootstrap"

const statusOutputSchema = z.object({
  ok: z.boolean(),
  stage: z.string(),
  plugin: z.string(),
})

export type StatusOutput = z.infer<typeof statusOutputSchema>

export const statusRpc = {
  id: "omo",
  methods: {
    status: {
      input: z.object({}),
      output: statusOutputSchema,
    },
  },
  events: {},
} satisfies Rpc.PortableDefinition

export async function statusHandler(): Promise<StatusOutput> {
  return {
    ok: true,
    stage: BOOTSTRAP_STAGE,
    plugin: PLUGIN_ID,
  }
}

type Cleanup = () => Promise<void> | void

export type BootstrapRpc = Pick<Plugin.Context["rpc"], "register">

export async function registerBootstrap(rpc: BootstrapRpc): Promise<Cleanup> {
  const registrations = [await rpc.register(statusRpc, { status: statusHandler })]

  return async (): Promise<void> => {
    for (const registration of registrations.reverse()) {
      try {
        await registration.dispose()
      } catch (error) {
        console.error("[oh-my-openagent/v2] cleanup failed", error)
      }
    }
  }
}

export interface V2HostOwners {
  /** Present only on the Effect host: the Native task component needs Effect-scoped owners. */
  readonly nativeTask?: NativeTaskEffectOwners
}

export function nativeTaskEnabled(options: Plugin.Context["options"] | undefined): boolean {
  return options?.["omo-native-task-enabled"] !== false
}

/** The lead team tools ride on the Native task component and default the same way. */
export function nativeTeamEnabled(options: Plugin.Context["options"] | undefined): boolean {
  return options?.["omo-native-team-enabled"] !== false
}

/** The fourteen `thread_*` eval host tools, on by default like Native. */
function nativeThreadsEnabled(options: Plugin.Context["options"] | undefined): boolean {
  return options?.["omo-native-threads-enabled"] !== false
}

/** The blocking `workflow` tool rides on the Native task component and defaults the same way. */
function nativeDagEnabled(options: Plugin.Context["options"] | undefined): boolean {
  return options?.["omo-native-dag-enabled"] !== false
}

export async function setupV2Host(context: Plugin.Context, owners: V2HostOwners = {}): Promise<Cleanup> {
  const cleanups: Cleanup[] = []
  try {
    const stockPrompts = new Set<string>()
    cleanups.push(await registerAgents(context.agent, { cwd: context.location.directory }, stockPrompts))
    cleanups.push(await registerGitMasterReadHook(context))
    const snapshot = loadRuntimeConfig({ cwd: context.location.directory })
    cleanups.push(await registerUltrawork(context, snapshot.config.keyword_detector))
    cleanups.push(await registerTodoFanoutReminder(context, { keywordDetector: snapshot.config.keyword_detector }))
    cleanups.push(await registerQuestionGates(context))
    cleanups.push(await registerCommentChecker(context))
    if (context.options?.["omo-memory-enabled"] !== false) {
      const { registerMemoryComponent } = await import("./memory")
      cleanups.push(await registerMemoryComponent(context))
    }
    if (context.options?.["omo-senpi-lsp-tools-enabled"] !== false) {
      const runtime = createMutationRuntime({
        ...(snapshot.config.formatOnMutation ? { formatOnMutation: snapshot.config.formatOnMutation } : {}),
        diagnosticsEnabled: context.options?.["omo-senpi-lsp-post-edit-diagnostics-enabled"] !== false,
      })
      cleanups.push(await runtime.register(context))
    }
    // Native computer use; created before eval so cells get its `computer` global and owned host tools.
    const computer =
      context.options?.["omo-computer-use-enabled"] !== false
        ? await import("./computer").then((module) => module.createComputerComponent(context))
        : undefined
    // An eval cell's `tools.task` reaches the Native task component through this port (S9d).
    const evalTask =
      owners.nativeTask && context.options?.["omo-native-eval-enabled"] !== false
        ? await import("./tools/eval-task-host-tool").then((module) => ({
            port: module.createEvalTaskPort(),
            tool: module.createEvalTaskHostTool,
          }))
        : undefined
    // Goal, ulw-execute and ulw-loop answer one settle through one idle hook, in Native's precedence, and the goal and
    // the loop share the footer status RPC.
    const goalEnabled = context.options?.["omo-goal-enabled"] !== false
    const ulwLoopEnabled =
      context.options?.["omo-native-eval-enabled"] !== false && context.options?.["omo-ulw-loop-enabled"] !== false
    const idle = createIdleContinuationChain()
    const footer = goalEnabled || ulwLoopEnabled ? createUlwLoopStatusRpc() : undefined
    if (footer) {
      const registration = await footer.register(context.rpc)
      cleanups.push(async () => {
        footer.close()
        await registration.dispose()
      })
    }
    if (context.options?.["omo-ulw-execute-enabled"] !== false) {
      const { registerUlwExecuteContinuation } = await import("./ulw-execute")
      cleanups.push(await registerUlwExecuteContinuation(context, { idle }))
    }
    // Native's goal trio (create_goal / update_goal / get_goal) and its continuation loop over the senpi engine's goal store.
    const goalModule = goalEnabled ? await import("./goal") : undefined
    let goal: typeof goalModule
    if (goalModule) {
      const loaded = goalModule
      // A goal engine that cannot load (another installed senpi version) leaves only the goal tools off.
      const disposeGoal = await loaded
        .registerGoal(context, { idle, ...(footer && { footer }) })
        .catch((error: unknown) => {
          console.warn(
            "[oh-my-openagent/v2] the Native goal tools are off:",
            error instanceof Error ? error.message : String(error),
          )
          return undefined
        })
      if (disposeGoal) {
        cleanups.push(disposeGoal)
        goal = loaded
      }
    }
    const registeredGoal = goal
    if (context.options?.["omo-native-eval-enabled"] !== false) {
      // The Native thread tools stay out of the direct tool list: owned host tools of an eval cell, and the same
      // bodies as Code Mode tools for OpenCode's own `execute` cell (D-034).
      const threads = nativeThreadsEnabled(context.options)
        ? (await import("./threads/component")).createThreadComponent(context)
        : undefined
      if (threads) {
        await threads.start()
        cleanups.push(threads.close)
        const { registerThreadCodemodeTools } = await import("./threads/codemode")
        const codemode = await registerThreadCodemodeTools(context.tool, threads.tools, (line) =>
          console.warn(`[oh-my-openagent/v2] ${line}`),
        )
        cleanups.push(() => codemode.dispose())
      }
      // Native `eval`, on by default like Native. Registers the tool only; senpi-codemode itself
      // is imported on the first call.
      const { registerNativeEval } = await import("./tools/native-eval")
      const directory = context.location.directory
      const ownedTools = [
        ...(evalTask ? [evalTask.tool(evalTask.port)] : []),
        ...(threads?.tools ?? []),
        ...(computer?.ownedTools ?? []),
      ]
      cleanups.push(
        await registerNativeEval(context, {
          ...(ownedTools.length > 0 && { ownedTools }),
          ...(computer?.kernelPreludes && { kernelPreludes: computer.kernelPreludes }),
          ...(registeredGoal && {
            goalStoreFile: (sessionID: string) =>
              registeredGoal.pinnedGoalFile(
                registeredGoal.goalStoreFile(
                  registeredGoal.goalStoreRef(registeredGoal.goalStoreRoot(context.location), sessionID),
                ),
              ),
          }),
        }),
      )
      if (ulwLoopEnabled) {
        const { registerUlwLoop } = await import("./ulw-loop")
        const { findContinuableWork } = await import("@oh-my-opencode/boulder-state")
        const { ulwExecuteSessionKey } = await import("./ulw-execute")
        // Native's loop defers to the ulw-execute continuation while the session has continuable boulder work.
        const deferTo = (sessionID: string) => findContinuableWork(directory, ulwExecuteSessionKey(sessionID)) !== null
        cleanups.push(await registerUlwLoop(context, { deferTo, idle, ...(footer && { footer }) }))
      }
    }
    if (computer) cleanups.push(await computer.register())
    if (goalEnabled || ulwLoopEnabled || context.options?.["omo-ulw-execute-enabled"] !== false)
      cleanups.push((await idle.register(context.session)).dispose)
    if (owners.nativeTask) {
      const { registerNativeTaskComponent } = await import("./orchestration/native-task/component")
      // The lead team tools share the Native task component's registry, kernel and service.
      const team = nativeTeamEnabled(context.options)
        ? (await import("./orchestration/native-team/component")).registerNativeTeamComponent
        : undefined
      const dag = nativeDagEnabled(context.options)
        ? (await import("./orchestration/native-dag/component")).registerNativeDagComponent
        : undefined
      cleanups.push(
        await registerNativeTaskComponent(context, owners.nativeTask, {
          ...(team && { team }),
          ...(dag && { dag: (host) => dag(host, context.rpc) }),
          ...(evalTask && { evalTask: evalTask.port }),
        }),
      )
    }
    if (context.options?.["omo-shared-skills-enabled"] !== false) {
      const { locateSharedSkillFiles, registerSharedSkills } = await import("./skills/shared-skills")
      const sharedSkills = await registerSharedSkills(context.skill, locateSharedSkillFiles())
      if (sharedSkills) cleanups.push(() => sharedSkills.dispose())
    }
    // Registered after every other context hook, so the model core lists the tools left once their visibility filters ran.
    if (context.options?.["omo-agent-model-prompts-enabled"] !== false) {
      const modelPrompts = await registerAgentModelPrompts(context.session, { stock: stockPrompts })
      cleanups.push(() => modelPrompts.dispose())
    }
    cleanups.push(await registerBootstrap(context.rpc))
  } catch (error) {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch (cleanupError) {
        console.error("[oh-my-openagent/v2] setup cleanup failed", cleanupError)
      }
    }
    throw error
  }
  let disposed = false
  return async () => {
    if (disposed) return
    disposed = true
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch (error) {
        console.error("[oh-my-openagent/v2] cleanup failed", error)
      }
    }
  }
}

export function setupV2EffectHost(context: EffectPlugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (!Bun.semver.satisfies(context.app.version, ">=2.2.6")) {
      return yield* Effect.die(new Error("Effect session transport requires OpenCode >=2.2.6"))
    }
    // Acquire first: component cleanup can still use this API before its owner finalizer joins requests.
    const bridge = yield* acquireEffectSessionBackendApi(context.session)
    console.info("[oh-my-openagent/v2] Effect session transport ready", context.app.version)
    // Acquired BEFORE the Promise component so scope finalization (LIFO) closes them after it.
    const nativeTask = nativeTaskEnabled(context.options)
      ? yield* Effect.flatMap(
          Effect.promise(() => import("./orchestration/native-task/component")),
          (component) => component.acquireNativeTaskEffectOwners(context, bridge),
        )
      : undefined
    yield* fromPromise({
      id: PLUGIN_ID,
      setup: (promiseContext) =>
        setupV2Host(
          {
            ...promiseContext,
            session: { ...promiseContext.session, ...bridge },
          },
          nativeTask ? { nativeTask } : {},
        ),
    }).effect(context)
  })
}

const omoV2Plugin = {
  ...Plugin.define({ id: PLUGIN_ID, setup: setupV2Host }),
  effect: setupV2EffectHost,
}

export default omoV2Plugin
