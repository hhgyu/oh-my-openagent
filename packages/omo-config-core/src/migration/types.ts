import { linkSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { DEFAULT_WRITE_FILE_SYSTEM, type OmoConfigEdit, type OmoConfigWriteFileSystem } from "../writer"

export type MigrationEnvironment = {
  readonly HOME?: string
  readonly USERPROFILE?: string
}

export type MigrationClock = {
  readonly now: () => number
  readonly sleep?: (milliseconds: number) => void
}

export type MigrationProcess = {
  readonly isAlive: (pid: number) => boolean
  readonly pid: number
}

export type MigrationFileSystem = OmoConfigWriteFileSystem & {
  readonly linkSync: (source: string, destination: string) => void
  readonly replaceIfContentsMatchSync: (path: string, expected: string, content: string) => boolean
  readonly removeIfContentsMatchSync: (path: string, expected: string) => boolean
}

export type MigrationSourceDescriptor = {
  readonly backupPath?: string
  readonly path: string
}

export type LoadedMigrationSource = MigrationSourceDescriptor & {
  readonly value: unknown
}

export type MigrationTransformResult = {
  readonly diagnostics: readonly string[]
  readonly document: Readonly<Record<string, unknown>>
}

export type MigrationTransform = (
  sources: readonly LoadedMigrationSource[],
) => Readonly<Record<string, unknown>> | MigrationTransformResult

export type MigrationTargetWriter = (input: {
  readonly backupPath?: string
  readonly edits: readonly OmoConfigEdit[]
  readonly env: MigrationEnvironment
  readonly fileSystem: MigrationFileSystem
  readonly targetPath: string
}) => MigrationTargetWriteResult | void

/** The timestamped copy of the pre-write target the writer kept, when the target already existed. */
export type MigrationTargetWriteResult = { readonly backupPath?: string }

export type MigrationBoundary =
  "journal-written" | "target-written" | "target-recorded" | "source-moved" | "source-recorded"

export type MigrationPlan = {
  readonly id: string
  /** Rewrites the current target document instead of no-clobber merging separate legacy sources. */
  readonly mode?: "merge" | "replace-target"
  /**
   * Content gate evaluated against the current target before anything is written. A plan that
   * returns false is skipped whole: no journal, no backup, no target write, and no `_migrations`
   * marker, so a config the migration has nothing to do to is left byte-identical.
   */
  readonly shouldRun?: (target: Readonly<Record<string, unknown>>) => boolean
  readonly sources: readonly MigrationSourceDescriptor[]
  readonly targetPath: string
  readonly transform: MigrationTransform
}

export type RunMigrationOptions = {
  readonly clock?: MigrationClock
  readonly env?: MigrationEnvironment
  readonly fileSystem?: MigrationFileSystem
  readonly id: string
  readonly isProcessAlive?: (pid: number) => boolean
  readonly leaseDurationMs?: number
  readonly mode?: "merge" | "replace-target"
  readonly onBoundary?: (boundary: MigrationBoundary) => void
  readonly pid?: number
  readonly shouldRun?: MigrationPlan["shouldRun"]
  readonly sources: readonly MigrationSourceDescriptor[]
  readonly targetPath: string
  readonly transform: MigrationTransform
  readonly writeTarget?: MigrationTargetWriter
}

export type MigrationPreview = {
  readonly backupMoves: readonly {
    readonly from: string
    readonly to: string
  }[]
  readonly targetPath: string
  readonly transform: Readonly<Record<string, unknown>>
}

export type MigrationRunResult = {
  readonly diagnostics: readonly string[]
  readonly journalResumed: boolean
  readonly preview?: MigrationPreview
  readonly status: "locked" | "migrated" | "planned" | "skipped"
  /** Where the pre-migration target was backed up, for a run that rewrote an existing target. */
  readonly targetBackupPath?: string
}

export type RunMigrationsOptions = Omit<
  RunMigrationOptions,
  "id" | "mode" | "shouldRun" | "sources" | "targetPath" | "transform"
> & {
  readonly afterMigrations?: (results: readonly MigrationRunResult[]) => void
  /** Recovery is durable even if discovery or a subsequent plan fails. */
  readonly onRecovered?: (result: MigrationRunResult) => void
  readonly discover: () => readonly MigrationPlan[]
  readonly dryRun?: boolean
}

export type MigrationBatchRunResult = {
  readonly journalResumed: boolean
  /** The pre-write copy a resumed journal's target write kept, when it rewrote an existing target. */
  readonly resumedTargetBackupPath?: string
  readonly results: readonly MigrationRunResult[]
  readonly status: "completed" | "locked"
}

export class MigrationValidationError extends Error {
  override readonly name = "MigrationValidationError"

  constructor(
    readonly targetPath: string,
    message: string,
  ) {
    super(`Migration validation failed for ${targetPath}: ${message}`)
  }
}

export class MigrationTransactionError extends Error {
  override readonly name = "MigrationTransactionError"

  constructor(message: string) {
    super(message)
  }
}

export const DEFAULT_MIGRATION_CLOCK: MigrationClock = {
  now: () => Date.now(),
}

export const DEFAULT_MIGRATION_PROCESS: MigrationProcess = {
  isAlive: (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return Reflect.get(error, "code") !== "ESRCH"
    }
  },
  pid: process.pid,
}

const NO_HARD_LINK_CODES: ReadonlySet<unknown> = new Set(["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"])

export type MigrationFileSystemHooks = {
  readonly linkSync?: typeof linkSync
  readonly beforeRestore?: (path: string, operation: "remove-mismatch" | "replace-mismatch" | "replace-publish") => void
}

export function createMigrationFileSystem(hooks?: MigrationFileSystemHooks): MigrationFileSystem {
  const hardLink = hooks?.linkSync ?? linkSync
  // exFAT and some network mounts have no hard links: an exclusive create keeps the lock exclusive there, without the
  // guarantee that a revoked source stops a publication that already read it.
  function link(source: string, destination: string): void {
    try {
      hardLink(source, destination)
    } catch (error) {
      if (!(error instanceof Error) || !NO_HARD_LINK_CODES.has(Reflect.get(error, "code"))) throw error
      const content = DEFAULT_WRITE_FILE_SYSTEM.readFileSync(source, "utf-8")
      DEFAULT_WRITE_FILE_SYSTEM.writeFileExclusiveSync(destination, content)
      // A write that stalled may have lost the path to a contender that found the file empty.
      if (!isUnchanged(destination, content)) {
        throw Object.assign(new Error(`${destination} was taken over while it was written`), { code: "EEXIST" })
      }
    }
  }
  function isUnchanged(path: string, content: string): boolean {
    try {
      return DEFAULT_WRITE_FILE_SYSTEM.readFileSync(path, "utf-8") === content
    } catch (error) {
      // Unreadable is not lost: the content was written, and the caller must be able to release it.
      return !(error instanceof Error) || Reflect.get(error, "code") !== "ENOENT"
    }
  }
  /** Links `source` to `path` unless `path` exists or a successor already took `source` away. */
  function linkIfFree(source: string, path: string): boolean {
    try {
      link(source, path)
      return true
    } catch (error) {
      const code = error instanceof Error ? Reflect.get(error, "code") : undefined
      if (code !== "EEXIST" && code !== "ENOENT") throw error
      return false
    }
  }
  function unlinkIfPresent(path: string): boolean {
    try {
      DEFAULT_WRITE_FILE_SYSTEM.unlinkSync(path)
      return true
    } catch (error) {
      if (!(error instanceof Error) || Reflect.get(error, "code") !== "ENOENT") throw error
      return false
    }
  }
  /** Removes the old lease of a renewal, unless a successor did. One that cannot be removed was not taken. */
  function isTakenOver(tombstone: string): boolean {
    try {
      return !unlinkIfPresent(tombstone)
    } catch {
      return false
    }
  }
  /** A lease that cannot go back stays where it is: acquirers respect it there until it ends or its owner releases it. */
  function restore(tombstone: string, path: string): void {
    if (linkIfFree(tombstone, path)) unlinkIfPresent(tombstone)
  }

  const fileSystem: MigrationFileSystem = {
    ...DEFAULT_WRITE_FILE_SYSTEM,
    linkSync: link,
    removeIfContentsMatchSync: (path: string, expected: string): boolean => {
      const tombstone = `${path}.removing-${randomUUID()}`
      try {
        DEFAULT_WRITE_FILE_SYSTEM.renameSync(path, tombstone)
      } catch (error) {
        if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return false
        throw error
      }
      if (DEFAULT_WRITE_FILE_SYSTEM.readFileSync(tombstone, "utf-8") === expected) {
        DEFAULT_WRITE_FILE_SYSTEM.unlinkSync(tombstone)
        return true
      }
      hooks?.beforeRestore?.(path, "remove-mismatch")
      restore(tombstone, path)
      return false
    },
    replaceIfContentsMatchSync: (path: string, expected: string, content: string): boolean => {
      const tombstone = `${path}.replacing-${randomUUID()}`
      try {
        DEFAULT_WRITE_FILE_SYSTEM.renameSync(path, tombstone)
      } catch (error) {
        if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return false
        throw error
      }
      if (DEFAULT_WRITE_FILE_SYSTEM.readFileSync(tombstone, "utf-8") !== expected) {
        hooks?.beforeRestore?.(path, "replace-mismatch")
        restore(tombstone, path)
        return false
      }
      const renewed = `${path}.renewing-${randomUUID()}`
      DEFAULT_WRITE_FILE_SYSTEM.writeFileExclusiveSync(renewed, content)
      let published = false
      try {
        hooks?.beforeRestore?.(path, "replace-publish")
        // The renewed lease is in place before the old one goes, so a contender always finds one of them.
        published = linkIfFree(renewed, path)
        if (!published) unlinkIfPresent(tombstone)
        // Whoever removes the tombstone owns the lease: a successor that removed it first has taken over.
        if (published && isTakenOver(tombstone)) {
          published = false
          fileSystem.removeIfContentsMatchSync(path, content)
        }
      } finally {
        try {
          unlinkIfPresent(renewed)
        } catch (error) {
          // The caller must learn that its renewal is live, or it could not release it. The copy left behind is inert.
          if (!published) throw error
        }
      }
      return published
    },
  }
  return fileSystem
}

export const DEFAULT_MIGRATION_FILE_SYSTEM: MigrationFileSystem = createMigrationFileSystem()
