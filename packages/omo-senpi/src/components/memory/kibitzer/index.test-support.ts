import { onTestFinished } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildIdentityPaths, RecallLedger } from "@oh-my-opencode/memory-core"
import type { OmoConfig, OmoMemorySettings } from "@oh-my-opencode/omo-config-core"
import type { ChildSpec, SenpiModelPort } from "@oh-my-opencode/senpi-task"
import { createMemoryBinding } from "../binding"
import { createMemoryIdentityContext, type MemoryIdentityContext } from "../context"
import { loadedMemoryConfig, MemoryFakeExtensionAPI, memorySettings } from "../memory.test-support"
import { readSessionWindow } from "../session-window"
import type { CollectedRecallCandidates } from "../recall-wiring"
import { createKibitzerComposition, type KibitzerComposition } from "./index"
import { candidate, fakeChild, withinMs, type FakeChild } from "./sidecar.test-support"
import type { AnyKibitzerSidecarTool } from "./tools/result"

const IDENTITY = "kibitzer-composition-agent"
export const SESSION_A = "main-session-a"
export const SESSION_B = "main-session-b"

const model: SenpiModelPort = { provider: "omo-mock", id: "mock-1" }
const models: SenpiModelPort[] = [model, { provider: "omo-mock", id: "mock-2" }]
export const registry = {
  getAvailable: () => models,
  find: (provider: string, modelId: string) =>
    models.find((entry) => entry.provider === provider && entry.id === modelId),
  getProviderAuth: () => undefined,
}

interface Harness {
  readonly root: string
  readonly context: MemoryIdentityContext
  readonly sessions: Map<string, MemoryIdentityContext>
  readonly pi: MemoryFakeExtensionAPI
  readonly composition: KibitzerComposition
  readonly specs: ChildSpec[]
  readonly children: FakeChild[]
  readonly collections: Array<{ readonly sessionId: string; readonly extraTexts: readonly string[] }>
  readonly warnings: Array<{ readonly message: string; readonly details: unknown }>
  /** Resolves when the sidecar next revives a child through `followUp` (an explicit signal, never a sleep). */
  nextFollowUp(): Promise<void>
  /** Candidate paths the scripted collector answers per session; empty means "nothing matched". */
  script(sessionId: string, paths: readonly string[]): void
  /** Holds the next collection until released: the ctx is long disposed by the time it answers. */
  holdNextCollection(): () => void
  nextChild(): Promise<FakeChild>
  /** A host event context that throws on every read once `disposed` is set, like senpi's `assertActive`. */
  eventCtx(sessionId: string, branchLength: number): { readonly ctx: Record<string, unknown>; dispose(): void }
  dispatch(event: string, payload: unknown, sessionId: string, branchLength: number): Promise<unknown[]>
}

export async function harness(
  overrides: Partial<OmoMemorySettings> = {},
  host: {
    /** The user's categories; by default `quick` is pinned to the mock model. */
    readonly categories?: OmoConfig["categories"]
    readonly sessionModel?: SenpiModelPort
    readonly projectTrusted?: boolean
    readonly activeTools?: readonly string[]
    readonly permissionPreset?: string | undefined
    readonly session?: { readonly grants?: ReadonlySet<string> } | undefined
    /** Starts the sidecar's real child in the engine instead of the recording fake. */
    readonly realChild?: boolean
    /** Leaves the transcripts' folder out of what the engine tells. */
    readonly hidesSessionDir?: boolean
    readonly directories?: (root: string) => {
      readonly cwd?: string
      readonly agentDir?: string
      readonly sessionDir?: string
    }
  } = {},
): Promise<Harness> {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-kibitzer-composition-")))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const identityPaths = buildIdentityPaths(join(root, "memory"), IDENTITY)
  const context = createMemoryIdentityContext({
    identity: IDENTITY,
    identityPaths,
    binding: createMemoryBinding({ identity: IDENTITY, repoPath: identityPaths.repo, boundAt: 1 }),
  })
  const sessions = new Map<string, MemoryIdentityContext>([
    [SESSION_A, context],
    [SESSION_B, context],
  ])
  const scripted = new Map<string, readonly string[]>()
  const specs: ChildSpec[] = []
  const children: FakeChild[] = []
  const childWaiters: Array<(child: FakeChild) => void> = []
  const followUpWaiters: Array<() => void> = []
  const collections: Harness["collections"] = []
  const warnings: Harness["warnings"] = []
  let held: Promise<void> | undefined
  const memory = memorySettings(overrides)
  const pi = new MemoryFakeExtensionAPI()
  const resolveContext = (sessionId: string): MemoryIdentityContext | undefined => sessions.get(sessionId)
  const composition = createKibitzerComposition({
    env: {},
    cwd: () => root,
    activeTools: () => host.activeTools ?? ["read", "eval"],
    permissionPreset: () => ("permissionPreset" in host ? host.permissionPreset : "full-access"),
    loadConfig: () => ({
      ...loadedMemoryConfig(memory),
      config: { memory, categories: host.categories ?? { quick: { model: "omo-mock/mock-1" } } },
    }),
    resolveContext,
    recall: {
      snapshotSession: async (eventCtx) => {
        try {
          return await readSessionWindow(eventCtx)
        } catch {
          return undefined
        }
      },
      collectCandidatesFromSnapshot: async (
        snapshot,
        extraTexts = [],
      ): Promise<CollectedRecallCandidates | undefined> => {
        collections.push({ sessionId: snapshot.id, extraTexts })
        // A real collection awaits git: by then the host has disposed the ctx behind `snapshot`.
        await (held ?? Promise.resolve())
        const bound = resolveContext(snapshot.id)
        const paths = scripted.get(snapshot.id) ?? []
        if (bound === undefined || paths.length === 0) return undefined
        return {
          sessionId: snapshot.id,
          context: bound,
          candidates: paths.map((path) => candidate(path)),
          surfaced: await new RecallLedger(bound.identityPaths.recallLedger).surfacedPaths(snapshot.id),
          maxItems: 2,
          transcript: [],
        }
      },
    },
    sendMessage: (message, sendOptions) => pi.sendMessage(message, sendOptions),
    appendEntry: (customType, data) => pi.appendEntry(customType, data),
    childStarter:
      host.realChild === true
        ? {}
        : {
            createRunner: () => ({
              start: async (spec) => {
                specs.push(spec)
                const generation = specs.filter((entry) => entry.parentSessionId === spec.parentSessionId).length
                const child = fakeChild({
                  sessionId: spec.parentSessionId,
                  generation,
                  prompt: spec.prompt,
                  tools: (spec.memberScopedTools ?? []) as readonly AnyKibitzerSidecarTool[],
                  maxItems: 2,
                })
                children.push(child)
                let armed = false
                // The fake handle's methods close over the fake, not `this`, so a wrapped copy is safe.
                return {
                  ...child.handle,
                  // The sidecar first waits on a child once its turn is armed; only then can it take tool calls.
                  waitForIdle() {
                    if (!armed) for (const waiter of childWaiters.splice(0)) waiter(child)
                    armed = true
                    return child.handle.waitForIdle()
                  },
                  async followUp(text) {
                    await child.handle.followUp(text)
                    for (const waiter of followUpWaiters.splice(0)) waiter()
                  },
                }
              },
            }),
          },
    logger: {
      info: () => {},
      warn: (message, details) => {
        warnings.push({ message, details })
      },
      error: () => {},
    },
  })
  composition.registerHooks(pi)

  function eventCtx(
    sessionId: string,
    branchLength: number,
  ): { readonly ctx: Record<string, unknown>; dispose(): void } {
    let disposed = false
    const guard = <T>(value: T): T => {
      if (disposed) throw new Error("event context disposed")
      return value
    }
    const branch = Array.from({ length: branchLength }, (_, index) => ({
      type: "message",
      id: `${sessionId}-${index}`,
      message: { role: index % 2 === 0 ? "user" : "assistant", content: [{ type: "text", text: `turn ${index}` }] },
    }))
    const ctx = {
      sessionManager: {
        getSessionId: () => guard(sessionId),
        ...(host.hidesSessionDir === true ? {} : { getSessionDir: () => guard(join(root, "sessions")) }),
        getBranch: async () => guard(branch),
        getEntries: async () => guard(branch),
      },
      get modelRegistry(): unknown {
        return guard(registry)
      },
      get model(): unknown {
        return guard(host.sessionModel)
      },
      session: "session" in host ? host.session : { grants: undefined },
      ...(host.directories?.(root) ?? { cwd: root, agentDir: join(root, "agent") }),
      hasPendingMessages: () => guard(false),
      isIdle: () => guard(false),
      ...(host.projectTrusted === undefined ? {} : { isProjectTrusted: () => guard(host.projectTrusted) }),
    }
    return {
      ctx,
      dispose: () => {
        disposed = true
      },
    }
  }

  return {
    root,
    context,
    sessions,
    pi,
    composition,
    specs,
    children,
    collections,
    warnings,
    script: (sessionId, paths) => {
      scripted.set(sessionId, paths)
    },
    holdNextCollection() {
      let release: () => void = () => {}
      held = new Promise<void>((resolve) => {
        release = resolve
      })
      return () => {
        held = undefined
        release()
      }
    },
    nextChild: () =>
      withinMs(new Promise<FakeChild>((resolve) => childWaiters.push(resolve)), "the next resident child"),
    nextFollowUp: () => withinMs(new Promise<void>((resolve) => followUpWaiters.push(resolve)), "the next followUp"),
    eventCtx,
    async dispatch(event, payload, sessionId, branchLength) {
      const host = eventCtx(sessionId, branchLength)
      const results = await pi.dispatch(event, payload, host.ctx)
      host.dispose()
      return results
    },
  }
}
