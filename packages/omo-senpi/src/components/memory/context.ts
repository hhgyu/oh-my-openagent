import { mkdir } from "@oh-my-opencode/memory-core/fs"

import {
  createMemoryReadObservations,
  type AutoIdentityMode,
  type MemoryIdentityPaths,
} from "@oh-my-opencode/memory-core"

import type { MemorySessionBinding } from "./binding"

export interface MemoryPendingLedger {
  pendingCompaction: boolean
  configRestartNotified: boolean
}

export interface MemoryRepoAccess {
  readonly path: string
  ensureRuntimeDirs(): Promise<void>
}

export interface MemoryIdentityContext {
  readonly identity: string
  readonly identityPaths: MemoryIdentityPaths
  /**
   * `<memory>/agents/<id>`: where this identity's memory lives once it owns a `repo/`. Equal to
   * `identityPaths.root` for every durable run, and the promotion target of a transient one
   * (transient-identity.ts).
   */
  readonly durableRoot: string
  readonly repoAccess: MemoryRepoAccess
  readonly binding: MemorySessionBinding
  readonly ledger: MemoryPendingLedger
  readonly readObservations?: ReturnType<typeof createMemoryReadObservations>
  readonly projectScope?: { readonly memoryRoot: string; readonly autoIdentity: AutoIdentityMode }
  readonly oneShot?: boolean
}

export function createMemoryIdentityContext(input: {
  readonly identity: string
  readonly identityPaths: MemoryIdentityPaths
  readonly binding: MemorySessionBinding
  readonly durableRoot?: string
  readonly projectScope?: { readonly memoryRoot: string; readonly autoIdentity: AutoIdentityMode }
  readonly oneShot?: boolean
}): MemoryIdentityContext {
  let repoAccess: MemoryRepoAccess | undefined
  return {
    identity: input.identity,
    identityPaths: input.identityPaths,
    durableRoot: input.durableRoot ?? input.identityPaths.root,
    binding: input.binding,
    ledger: { pendingCompaction: false, configRestartNotified: false },
    readObservations: createMemoryReadObservations(input.identityPaths.repo),
    ...(input.projectScope === undefined ? {} : { projectScope: input.projectScope }),
    ...(input.oneShot === undefined ? {} : { oneShot: input.oneShot }),
    get repoAccess(): MemoryRepoAccess {
      repoAccess ??= {
        path: input.identityPaths.repo,
        ensureRuntimeDirs: () => ensureIdentityRuntimeDirs(input.identityPaths),
      }
      return repoAccess
    },
  }
}

/** First-write seam: callers invoke this before mutation; reads must never create identity storage. */
export function getMemoryRepo(context: MemoryIdentityContext): MemoryRepoAccess {
  return context.repoAccess
}

export async function ensureIdentityRuntimeDirs(paths: MemoryIdentityPaths): Promise<void> {
  await Promise.all(
    [
      paths.locks,
      paths.transcripts,
      paths.reflection,
      paths.reflectionSessions,
      paths.worktrees,
      paths.viewers,
      paths.pushQueue,
      paths.factsQueue,
      paths.facts,
      paths.notices,
    ].map((path) => mkdir(path, { recursive: true, mode: 0o700 })),
  )
}
