import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { toPosixPath } from "../internal/posix-path"
import { resolveHomeDir } from "../loader"
import type { MigrationClock, MigrationEnvironment, MigrationFileSystem, MigrationProcess } from "./types"

const DEFAULT_LEASE_DURATION_MS = 30_000
const GUARD_LEASE_DURATION_MS = 1_000
// A live owner must miss two extra renewal windows before takeover; dead owners remain reclaimable at expiry.
const LIVE_OWNER_STALE_LEASE_MULTIPLIER = 2
const MUTATION_GUARD_RETRY_DELAYS_MS = [2, 4, 8, 16, 32] as const
const MUTATION_GUARD_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4))

type LockRecord = {
  readonly leaseExpiresAt: number
  readonly pid: number
  readonly nonce?: string
}

export type MigrationLock = {
  readonly release: () => void
  readonly renew: () => void
}

export function migrationLockPath(env: MigrationEnvironment): string {
  return toPosixPath(join(resolveHomeDir(env), ".omo", ".migration.lock"))
}

function mutationGuardPath(env: MigrationEnvironment): string {
  return `${migrationLockPath(env)}.guard`
}

function isFileExistsError(error: unknown): boolean {
  return error instanceof Error && Reflect.get(error, "code") === "EEXIST"
}

function isFileMissingError(error: unknown): boolean {
  return error instanceof Error && Reflect.get(error, "code") === "ENOENT"
}

function parseLockRecord(content: string): LockRecord | null {
  try {
    const value: unknown = JSON.parse(content)
    if (typeof value !== "object" || value === null) return null
    const pid = Reflect.get(value, "pid")
    const leaseExpiresAt = Reflect.get(value, "leaseExpiresAt")
    const nonce = Reflect.get(value, "nonce")
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1) return null
    if (typeof leaseExpiresAt !== "number" || !Number.isFinite(leaseExpiresAt)) return null
    if (nonce !== undefined && (typeof nonce !== "string" || nonce.length === 0)) return null
    return { leaseExpiresAt, pid, nonce }
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
}

function leaseContent(process: MigrationProcess, clock: MigrationClock, duration: number, nonce: string): string {
  return `${JSON.stringify({ leaseExpiresAt: clock.now() + duration, nonce, pid: process.pid })}\n`
}

function isReclaimable(
  record: LockRecord,
  clock: MigrationClock,
  process: MigrationProcess,
  leaseDurationMs: number,
): boolean {
  const now = clock.now()
  if (record.leaseExpiresAt > now) return false
  if (!process.isAlive(record.pid)) return true
  return record.leaseExpiresAt + leaseDurationMs * LIVE_OWNER_STALE_LEASE_MULTIPLIER <= now
}

function sleepSync(clock: MigrationClock, milliseconds: number): void {
  if (clock.sleep !== undefined) {
    clock.sleep(milliseconds)
    return
  }
  Atomics.wait(MUTATION_GUARD_SLEEP_VIEW, 0, 0, milliseconds)
}

function readIfPresent(fileSystem: MigrationFileSystem, path: string): string | null {
  try {
    return fileSystem.readFileSync(path, "utf-8")
  } catch (error) {
    if (!isFileMissingError(error)) throw error
    return null
  }
}

function unlinkIfPresent(fileSystem: MigrationFileSystem, path: string): void {
  try {
    fileSystem.unlinkSync(path)
  } catch (error) {
    if (!isFileMissingError(error)) throw error
  }
}

function isGuardHeld(fileSystem: MigrationFileSystem, guardPath: string, guardContent: string): boolean {
  try {
    return fileSystem.readFileSync(guardPath, "utf-8") === guardContent
  } catch (error) {
    // Unreadable is not lost: the new lock must reach its caller, who alone can release it.
    return !isFileMissingError(error)
  }
}

function revokePublication(fileSystem: MigrationFileSystem, guardPath: string, nonce: string): void {
  unlinkIfPresent(fileSystem, `${guardPath}.${nonce}`)
}

function acquireMutationGuard(
  input: {
    readonly clock: MigrationClock
    readonly env: MigrationEnvironment
    readonly fileSystem: MigrationFileSystem
    readonly process: MigrationProcess
  },
  nonce = randomUUID(),
): string | null {
  const path = mutationGuardPath(input.env)
  for (let attempt = 0; attempt <= MUTATION_GUARD_RETRY_DELAYS_MS.length; attempt += 1) {
    const content = leaseContent(input.process, input.clock, GUARD_LEASE_DURATION_MS, nonce)
    try {
      input.fileSystem.writeFileExclusiveSync(path, content)
      return content
    } catch (error) {
      if (!isFileExistsError(error)) throw error
    }

    try {
      const observedContent = input.fileSystem.readFileSync(path, "utf-8")
      const observed = parseLockRecord(observedContent)
      if (observed === null || isReclaimable(observed, input.clock, input.process, GUARD_LEASE_DURATION_MS)) {
        if (observed?.nonce && /^[\da-f-]{36}$/.test(observed.nonce)) {
          revokePublication(input.fileSystem, path, observed.nonce)
        }
        input.fileSystem.removeIfContentsMatchSync(path, observedContent)
      }
    } catch (error) {
      if (!isFileMissingError(error)) throw error
    }

    const retryDelayMs = MUTATION_GUARD_RETRY_DELAYS_MS[attempt]
    if (retryDelayMs !== undefined) sleepSync(input.clock, retryDelayMs)
  }
  return null
}

function releaseMutationGuard(input: {
  readonly env: MigrationEnvironment
  readonly fileSystem: MigrationFileSystem
  readonly content: string
}): void {
  input.fileSystem.removeIfContentsMatchSync(mutationGuardPath(input.env), input.content)
}

export function acquireMigrationLock(input: {
  readonly clock: MigrationClock
  readonly env: MigrationEnvironment
  readonly fileSystem: MigrationFileSystem
  readonly leaseDurationMs?: number
  readonly process: MigrationProcess
}): MigrationLock | null {
  const leaseDurationMs = input.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS
  const path = migrationLockPath(input.env)
  input.fileSystem.mkdirSync(toPosixPath(join(resolveHomeDir(input.env), ".omo")), {
    recursive: true,
  })

  const directory = toPosixPath(dirname(path))
  const displacedRecords = (): {
    readonly file: string
    readonly isLease: boolean
    readonly record: LockRecord | null
  }[] =>
    input.fileSystem.readdirSync(directory).flatMap((name) => {
      const match = /^\.migration\.lock(\.guard)?\.(?:removing|replacing)-[\da-f-]{36}$/.exec(name)
      const file = toPosixPath(join(directory, name))
      const content = match === null ? null : readIfPresent(input.fileSystem, file)
      return match === null || content === null
        ? []
        : [{ file, isLease: match[1] === undefined, record: parseLockRecord(content) }]
    })
  /** A mutation that could not finish leaves this owner's lease in a displaced file, which would block successors. */
  const removeDisplacedLeases = (nonce: string): void => {
    for (const { file, record } of displacedRecords())
      if (record?.nonce === nonce) unlinkIfPresent(input.fileSystem, file)
  }

  const createLock = (nonce: string, currentContent: string): MigrationLock => {
    let ownedContent = currentContent
    const mutate = (mutation: (nextContent: string) => boolean): void => {
      const guardContent = acquireMutationGuard(input)
      if (guardContent === null) throw new Error("Migration lock mutation is busy")
      try {
        const renewedContent = leaseContent(input.process, input.clock, leaseDurationMs, nonce)
        if (!mutation(renewedContent)) throw new Error("Migration lock ownership was lost")
        ownedContent = renewedContent
      } finally {
        releaseMutationGuard({ env: input.env, fileSystem: input.fileSystem, content: guardContent })
      }
    }
    return {
      release: (): void => {
        const guardContent = acquireMutationGuard(input)
        if (guardContent === null) {
          // Without the guard, look before moving anything. A successor that arrives in between is put back.
          if (readIfPresent(input.fileSystem, path) === ownedContent)
            input.fileSystem.removeIfContentsMatchSync(path, ownedContent)
          removeDisplacedLeases(nonce)
          return
        }
        try {
          input.fileSystem.removeIfContentsMatchSync(path, ownedContent)
          removeDisplacedLeases(nonce)
        } finally {
          releaseMutationGuard({ env: input.env, fileSystem: input.fileSystem, content: guardContent })
        }
      },
      renew: (): void => {
        mutate((renewedContent) => input.fileSystem.replaceIfContentsMatchSync(path, ownedContent, renewedContent))
      },
    }
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const nonce = randomUUID()
    const guardPath = mutationGuardPath(input.env)
    const staged = `${guardPath}.${nonce}`
    const currentContent = leaseContent(input.process, input.clock, leaseDurationMs, nonce)
    // Publish the source before the guard so revocation can never precede staging.
    input.fileSystem.writeFileExclusiveSync(staged, currentContent)
    let guardContent: string | null = null
    let isPublished = false
    try {
      guardContent = acquireMutationGuard(input, nonce)
      if (guardContent === null) return null
      if (!input.fileSystem.existsSync(path)) {
        // A stalled mutation can outlive its guard while the successor's lease is still displaced.
        for (const { file, isLease, record } of displacedRecords()) {
          if (record && !isReclaimable(record, input.clock, input.process, leaseDurationMs)) {
            if (isLease) return null
            continue
          }
          // Taking the expired lease away keeps the stalled mutation from putting it back after this takeover.
          unlinkIfPresent(input.fileSystem, file)
        }
        try {
          if (input.fileSystem.readFileSync(guardPath, "utf-8") !== guardContent) return null
          input.fileSystem.linkSync(staged, path)
          // Without hard links a publication can outlive its guard and land while a successor's lease is displaced.
          if (!isGuardHeld(input.fileSystem, guardPath, guardContent)) {
            input.fileSystem.removeIfContentsMatchSync(path, currentContent)
            return null
          }
          isPublished = true
          return createLock(nonce, currentContent)
        } catch (error) {
          if (isFileMissingError(error)) return null
          if (!isFileExistsError(error)) throw error
        }
      }

      let observedContent: string
      try {
        observedContent = input.fileSystem.readFileSync(path, "utf-8")
      } catch (error) {
        if (isFileMissingError(error)) continue
        throw error
      }
      const observed = parseLockRecord(observedContent)
      if (observed !== null && !isReclaimable(observed, input.clock, input.process, leaseDurationMs)) return null
      input.fileSystem.removeIfContentsMatchSync(path, observedContent)
    } finally {
      try {
        try {
          revokePublication(input.fileSystem, guardPath, nonce)
        } finally {
          if (guardContent !== null)
            releaseMutationGuard({ env: input.env, fileSystem: input.fileSystem, content: guardContent })
        }
      } catch (error) {
        // The caller must get a published lock, or nobody could release it. The staged copy left behind is inert and
        // the guard expires within a second.
        if (!isPublished) throw error
      }
    }
  }
  return null
}
