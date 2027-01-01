import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "../fs/resilient"
import type { Stats } from "../fs/resilient"
import { randomUUID } from "node:crypto"
import { dirname } from "node:path"

import { getPidLiveness, getProcessStartIdentity } from "../locks"
import { type OsLockAttempt, tryLockExclusive } from "../locks/os-file-lock"
import { startIdentitiesConflict } from "../locks/process-identity"

export type JournalLock = <T>(lockPath: string, task: () => Promise<T>, signal?: AbortSignal) => Promise<T>

/**
 * Thrown when acquiring a transcript journal lock takes longer than the acquisition wait.
 * Replaces the raw EEXIST that used to escape through the extension event surface: callers
 * that treat journal writes as best-effort (the agent_settled reconcile) catch this and
 * degrade to a no-op so a contended lock never surfaces as an extension error.
 */
export class JournalLockTimeoutError extends Error {
  readonly retriable = true

  constructor(readonly lockPath: string) {
    super(`Timed out acquiring transcript journal lock: ${lockPath}`)
    this.name = "JournalLockTimeoutError"
  }
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, milliseconds)
    const onAbort = (): void => finish(signal?.reason ?? new DOMException("The operation was aborted", "AbortError"))
    signal?.addEventListener("abort", onAbort, { once: true })
    function finish(error?: unknown): void {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (error === undefined) resolve()
      else reject(error)
    }
  })
}

/** How long a contender waits for another process's lock, measured with Date.now() from its own turn. */
export const ACQUISITION_WAIT_MS = 5_000
const RETRY_DELAY_MS = 10

type OwnerPayload = { readonly pid: number; readonly startIdentity: string }
type KernelLock = "locked" | "busy" | "unavailable"
type DirectoryGuard =
  { readonly kind: "held"; readonly fd: number } | { readonly kind: "busy" } | { readonly kind: "unavailable" }

let ownStartIdentity: string | undefined

function pathStat(lockPath: string): Stats | null {
  try {
    return statSync(lockPath)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

function readRawIfPresent(path: string): string | null {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

function parseOwner(raw: string): OwnerPayload | null {
  const [pidText, startIdentity] = raw.trimEnd().split("\n")
  const pid = Number.parseInt(pidText ?? "", 10)
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  return { pid, startIdentity: startIdentity ?? "" }
}

async function isOwnerDead(owner: OwnerPayload): Promise<boolean> {
  const liveness = getPidLiveness(owner.pid)
  if (liveness === "dead") return true
  if (liveness === "unknown" || owner.startIdentity.length === 0 || owner.startIdentity === "unavailable") return false
  const actual = await getProcessStartIdentity(owner.pid)
  return actual !== null && actual !== "unavailable" && startIdentitiesConflict(owner.startIdentity, actual)
}

function kernelLock(attempt: OsLockAttempt): KernelLock {
  if (attempt.kind === "acquired") return "locked"
  if (attempt.kind === "busy") return "busy"
  return "unavailable"
}

function unlinkIfPresent(lockPath: string): void {
  try {
    unlinkSync(lockPath)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // A failed close cannot restore the lock; the fd is no longer used by this contender.
  }
}

async function tryLockDirectory(lockPath: string): Promise<DirectoryGuard> {
  let fd: number
  try {
    fd = openSync(dirname(lockPath), "r", 0o600)
  } catch {
    return { kind: "unavailable" }
  }
  const outcome = kernelLock(await tryLockExclusive(fd))
  if (outcome === "locked") return { kind: "held", fd }
  closeQuietly(fd)
  return outcome === "busy" ? { kind: "busy" } : { kind: "unavailable" }
}

function discardCreated(lockPath: string, fd: number): void {
  let linked = false
  try {
    linked = fstatSync(fd).nlink > 0
  } catch {
    linked = false
  }
  closeQuietly(fd)
  if (linked) unlinkIfPresent(lockPath)
}

async function writeOwner(lockPath: string, fd: number): Promise<void> {
  try {
    const startIdentity = ownStartIdentity ?? (await getProcessStartIdentity(process.pid)) ?? ""
    if (ownStartIdentity === undefined && startIdentity.length > 0) ownStartIdentity = startIdentity
    const payload = Buffer.from(`${process.pid}\n${startIdentity}\n`, "utf8")
    let offset = 0
    while (offset < payload.length) {
      const written = writeSync(fd, payload, offset, payload.length - offset)
      if (written <= 0) throw new Error(`fs write made no progress at offset ${offset}`)
      offset += written
    }
  } catch (error) {
    discardCreated(lockPath, fd)
    throw error
  }
}

/**
 * Whether the lock at `path` was left behind: a dead pid (ESRCH), a live pid whose recorded start
 * identity no longer matches (pid reuse), or a payload-free file older than the acquisition wait,
 * whose creator died between open and write.
 */
async function isAbandoned(path: string): Promise<boolean> {
  const snapshot = readRawIfPresent(path)
  if (snapshot === null) return false
  const current = pathStat(path)
  if (current === null) return false
  const owner = parseOwner(snapshot)
  const abandoned = owner === null ? Date.now() - current.mtimeMs > ACQUISITION_WAIT_MS : await isOwnerDead(owner)
  return abandoned && readRawIfPresent(path) === snapshot
}

/** A claim is abandoned only when the process it names is proven gone; its age says nothing. */
async function isClaimAbandoned(claimPath: string): Promise<boolean> {
  const owner = parseOwner(readRawIfPresent(claimPath) ?? "")
  return owner !== null && (await isOwnerDead(owner))
}

/**
 * Makes this contender the only one that may remove the stale lock, on every system. The claim is written aside and
 * hard-linked to its name, so it is never seen empty or partial. A claim whose owner died is never removed, so that no
 * two contenders can take its place; the next one is numbered one higher. Returns the claim to remove afterwards, or
 * null while another contender holds one.
 */
async function claimReclaim(lockPath: string): Promise<string | null> {
  const draft = `${lockPath}.claim-${randomUUID()}`
  const fd = openSync(draft, "wx", 0o600)
  await writeOwner(draft, fd)
  try {
    fsyncSync(fd)
    for (let attempt = 0; ; attempt += 1) {
      const claimPath = `${lockPath}.reclaim.${attempt}`
      try {
        linkSync(draft, claimPath)
        return claimPath
      } catch (error) {
        const code = errorCode(error)
        // Windows answers EPERM or EACCES while a removed file is still open somewhere: try again later.
        if (code === "EPERM" || code === "EACCES") return null
        if (code !== "EEXIST") throw error
        if (!(await isClaimAbandoned(claimPath))) return null
      }
    }
  } finally {
    closeQuietly(fd)
    unlinkIfPresent(draft)
  }
}

/**
 * Reclaims a lock whose owner is provably gone. The lock is judged again under the claim: only the claim's holder
 * removes a stale lock, so the file it judged is the file it removes. An older omo takes no claim and can still remove
 * a lock another process has just taken. New contenders also hold the directory kernel lock where there is one.
 */
async function tryReclaimStaleLock(lockPath: string): Promise<void> {
  if (!(await isAbandoned(lockPath))) return
  const claimPath = await claimReclaim(lockPath)
  if (claimPath === null) return
  try {
    if (await isAbandoned(lockPath)) unlinkIfPresent(lockPath)
  } finally {
    unlinkIfPresent(claimPath)
  }
}

function throwIfDeadlinePassed(lockPath: string, deadline: number, signal: AbortSignal | undefined): void {
  signal?.throwIfAborted()
  if (Date.now() >= deadline) throw new JournalLockTimeoutError(lockPath)
}

async function acquireAndRun<T>(lockPath: string, task: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  // The acquisition wait is measured from when THIS contender actually gets its turn, so a
  // same-process holder that ran before us on the queue never eats our cross-process budget.
  const deadline = Date.now() + ACQUISITION_WAIT_MS
  for (;;) {
    // Abort before acquisition leaves no lock file behind (IC-11), so a drain that already
    // returned never creates and deletes state.lock behind the caller's back.
    signal?.throwIfAborted()
    const guard = await tryLockDirectory(lockPath)
    if (guard.kind === "busy") {
      throwIfDeadlinePassed(lockPath, deadline, signal)
      await delay(RETRY_DELAY_MS, signal)
      continue
    }
    try {
      let fd: number
      try {
        fd = openSync(lockPath, "wx", 0o600)
      } catch (error) {
        if (errorCode(error) !== "EEXIST" || Date.now() >= deadline) {
          throw new JournalLockTimeoutError(lockPath)
        }
        signal?.throwIfAborted()
        await tryReclaimStaleLock(lockPath)
        throwIfDeadlinePassed(lockPath, deadline, signal)
        await delay(RETRY_DELAY_MS, signal)
        continue
      }
      await writeOwner(lockPath, fd)
      if (guard.kind === "unavailable" && fstatSync(fd).nlink === 0) {
        closeQuietly(fd)
        throwIfDeadlinePassed(lockPath, deadline, signal)
        await delay(RETRY_DELAY_MS, signal)
        continue
      }
      try {
        signal?.throwIfAborted()
        return await task()
      } finally {
        let stillLinked = false
        try {
          stillLinked = fstatSync(fd).nlink > 0
        } catch {
          stillLinked = false
        }
        closeQuietly(fd)
        if (stillLinked) unlinkIfPresent(lockPath)
      }
    } finally {
      if (guard.kind === "held") closeQuietly(guard.fd)
    }
  }
}

/** Per-lockPath FIFO that serializes acquisitions from THIS process so overlapping journal work never fights itself for the file; cross-process contention stays arbitrated by the file lock bounded by the acquisition wait. */
const queueTails = new Map<string, Promise<void>>()

export const withLocalJournalLock: JournalLock = (lockPath, task, signal) => {
  const previous = queueTails.get(lockPath) ?? Promise.resolve()
  let queued = true
  const run = previous
    .catch(() => undefined)
    .then(() => {
      queued = false
      signal?.throwIfAborted()
      return acquireAndRun(lockPath, task, signal)
    })
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  queueTails.set(lockPath, tail)
  void tail.then(() => {
    if (queueTails.get(lockPath) === tail) queueTails.delete(lockPath)
  })
  if (signal === undefined) return run
  // Cancelling a queued caller must release its wait, not the FIFO barrier: later callers
  // still wait for the actual holder, and this entry checks cancellation before acquisition.
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (queued) reject(signal.reason)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    void run.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}
