import { randomUUID } from "node:crypto"
import { link, readdir, rename, unlink } from "../fs/resilient"
import { hostname } from "node:os"
import path from "node:path"

import type { LockRecord } from "./lock-record"
import { isSameOwner, readOwner, type OwnerSnapshot } from "./lock-owner"
import { getPidLiveness, getProcessStartIdentity, startIdentitiesConflict } from "./process-identity"
import { recordProvenDeadTakeover } from "./proven-dead-takeovers"
import {
  currentCandidateFs,
  isCandidatePublishRace,
  isLinkUnsupported,
  isUnlinkSharingError,
  publishExclusive,
} from "./publish"

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

/**
 * The one stale-owner policy every lock domain shares: an owner is dead only on proof - a pid the
 * kernel no longer knows, or a live pid whose start identity contradicts the recorded one (the pid
 * was recycled). Another host, an unknown liveness or an incomparable identity all keep the owner.
 */
export async function isLockOwnerProvenDead(owner: LockRecord): Promise<boolean> {
  if (owner.hostname !== hostname()) return false
  if (!(await isProcessProvenDead(owner.pid, owner.process_start))) return false
  return owner.co_owner === undefined || isProcessProvenDead(owner.co_owner.pid, owner.co_owner.process_start)
}

async function isProcessProvenDead(pid: number, recordedStart: string): Promise<boolean> {
  const liveness = getPidLiveness(pid)
  if (liveness === "dead") return true
  if (liveness === "unknown") return false

  const actualStart = await getProcessStartIdentity(pid)
  if (actualStart === null || recordedStart === "unavailable") return false
  return startIdentitiesConflict(recordedStart, actualStart)
}

// The recovery lock's only voluntary remover is its nonce-matched holder, so a holder
// SIGKILLed inside recoverStaleOwner leaks a file that would otherwise block every future
// eviction of the primary. Apply the same proven-dead test the primary gets; an incomplete
// record stays held through the same grace period before it can be reclaimed.
//
// rename-then-inspect instead of unlink: rename is atomic, so exactly one reaper obtains the
// inode. If the bytes it obtained are not the dead record it saw, another contender already
// reaped that record and published a fresh live holder in between, so the file is handed back
// with link (EEXIST means yet another contender republished first, and nothing is lost: the
// displaced holder's fence refuses once its record left the path). A tombstone a dead-owner sweep
// collected meanwhile reads as gone, which leaves the recovery path free to publish.
// The tombstone name must not match LEAKED_CANDIDATE_NAME in candidate-sweep.ts, otherwise a
// concurrent stale-candidate sweep could delete it while it is still being inspected.
async function isRecoverableOwner(owner: OwnerSnapshot, now: number, incompleteLockGraceMs: number): Promise<boolean> {
  if (owner.record !== null) return isLockOwnerProvenDead(owner.record)
  return now - owner.mtimeMs > incompleteLockGraceMs
}

async function reclaimStaleRecoveryLock(
  recoveryPath: string,
  now: number,
  incompleteLockGraceMs: number,
): Promise<boolean> {
  const stale = await readOwner(recoveryPath)
  if (stale === null || !(await isRecoverableOwner(stale, now, incompleteLockGraceMs))) return false
  return removeRecoveryOwner(recoveryPath, stale)
}

async function removeRecoveryOwner(recoveryPath: string, stale: OwnerSnapshot): Promise<boolean> {
  const tombstonePath = `${recoveryPath}.reaping-${randomUUID()}`
  try {
    await rename(recoveryPath, tombstonePath)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false
    // Windows refuses to rename a file another process holds open; leave it to that holder.
    if (isUnlinkSharingError(error)) return false
    throw error
  }

  const moved = await readOwner(tombstonePath)
  if (moved === null) return true
  if (isSameOwner(moved, stale)) {
    await unlinkUnlessGone(tombstonePath)
    if (stale.record !== null && RECOVERY_NONCE.test(stale.record.nonce)) {
      await unlinkUnlessGone(heldLinkPath(recoveryPath, stale.record.nonce))
    }
    return true
  }

  try {
    // Promotion renames the candidate to the retained link. Try the names in that order
    // so a concurrent promotion cannot hide both. Release retires the last name.
    if (moved.record === null) await link(tombstonePath, recoveryPath)
    else if (RECOVERY_NONCE.test(moved.record.nonce)) {
      try {
        await link(recoveryCandidate(recoveryPath, moved.record), recoveryPath)
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error
        await link(heldLinkPath(recoveryPath, moved.record.nonce), recoveryPath)
      }
    }
  } catch (error) {
    const code = errorCode(error)
    if (code !== "EEXIST" && code !== "ENOENT") throw error
  }
  await unlinkUnlessGone(tombstonePath)
  return false
}

async function unlinkUnlessGone(target: string): Promise<void> {
  try {
    await unlink(target)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
}

const RECOVERY_NONCE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export function heldLinkPath(recoveryPath: string, nonce: string): string {
  return `${recoveryPath}.held-${nonce}`
}

function recoveryCandidate(recoveryPath: string, record: LockRecord): string {
  return `${recoveryPath}.pending-${record.nonce}`
}

// Only the publication winner may block other reapers. Promote its private inode, never
// the public path, which a delayed reaper may already have replaced with a successor.
export async function publishRecoveryLock(recoveryPath: string, record: LockRecord): Promise<boolean> {
  const candidate = recoveryCandidate(recoveryPath, record)
  if (!(await publishExclusive(candidate, record, { privateRecoveryClaim: true }))) return false
  try {
    await link(candidate, recoveryPath)
  } catch (error) {
    await unlinkUnlessGone(candidate)
    if (isCandidatePublishRace(error)) return false
    if (isLinkUnsupported(error)) return false
    throw error
  }
  try {
    await rename(candidate, heldLinkPath(recoveryPath, record.nonce))
  } catch (error) {
    await unlinkUnlessGone(candidate)
    await releaseRecoveryLock(recoveryPath, record)
    throw error
  }
  return true
}

// Retire the retained link before anything else: a reaper holding our record in a tombstone, however
// many hand-backs it or a second reaper attempts later, can then no longer restore it, so the
// release below cannot be followed by a revival that leaves this live pid owning the lock forever.
// The tombstone scan removes a record a reaper still holds, and the path is released once more for
// a record restored before the retirement.
export async function releaseRecoveryLock(recoveryPath: string, record: Pick<LockRecord, "nonce">): Promise<boolean> {
  await unlinkUnlessGone(heldLinkPath(recoveryPath, record.nonce))
  const release = async () => {
    const owner = await readOwner(recoveryPath)
    if (owner?.record?.nonce !== record.nonce) return false
    return removeRecoveryOwner(recoveryPath, owner)
  }
  if (await release()) return true
  const directory = path.dirname(recoveryPath)
  const prefix = `${path.basename(recoveryPath)}.reaping-`
  let removed = false
  for (const name of await readdir(directory)) {
    if (!name.startsWith(prefix)) continue
    const tombstonePath = path.join(directory, name)
    const owner = await readOwner(tombstonePath)
    if (owner?.record?.nonce !== record.nonce) continue
    await unlinkUnlessGone(tombstonePath)
    removed = true
  }
  const released = await release()
  return released || removed
}

export async function recoverStaleOwner(
  lockPath: string,
  snapshot: OwnerSnapshot,
  contender: LockRecord,
  now: number,
  incompleteLockGraceMs: number,
): Promise<boolean> {
  if (!(await isRecoverableOwner(snapshot, now, incompleteLockGraceMs))) return false

  const recoveryPath = `${lockPath}.recovery`
  const recoveryRecord: LockRecord = {
    ...contender,
    nonce: randomUUID(),
    created_at: new Date().toISOString(),
    purpose: `${contender.purpose}:recovery`,
  }
  // Bounded to one reclaim and one re-publish so a waitTimeoutMs: 0 caller (the bind-time
  // reconcile path) recovers a doubly-stale lock in a single pass without introducing a spin.
  for (let attempt = 0; ; attempt += 1) {
    // Read before publishing, as for the primary: while a live contender visibly holds the recovery
    // lock, a publish here is a doomed create+fsync+link+unlink cycle repeated on every retry tick.
    const recoveryOwner = await readOwner(recoveryPath)
    if (recoveryOwner === null && (await publishRecoveryLock(recoveryPath, recoveryRecord))) break
    if (attempt > 0 || !(await reclaimStaleRecoveryLock(recoveryPath, now, incompleteLockGraceMs))) return false
  }

  try {
    // A delayed reaper can move a live recovery name after its holder's last check.
    // Its nonce-specific link remains until that holder finishes with the primary.
    const directory = path.dirname(recoveryPath)
    const prefix = `${path.basename(recoveryPath)}.held-`
    for (const name of await readdir(directory)) {
      if (!name.startsWith(prefix) || name === prefix + recoveryRecord.nonce) continue
      const owner = await readOwner(path.join(directory, name))
      if (owner && !(await isRecoverableOwner(owner, now, incompleteLockGraceMs))) return false
    }
    const current = await readOwner(lockPath)
    if (current === null) return true
    if (!isSameOwner(current, snapshot)) return false
    if (!(await isRecoverableOwner(current, now, incompleteLockGraceMs))) return false
    // Fence: only unlink the primary while this contender still owns the recovery lock. A
    // reaper that grabbed our live record and handed it back may have lost that hand-back to
    // a third contender's publish; in that case the critical section is no longer ours.
    const fence = await readOwner(recoveryPath)
    if (fence === null || fence.record?.nonce !== recoveryRecord.nonce) return false
    try {
      await unlink(lockPath)
    } catch (error) {
      // Its owner may release after our final read. Retry exclusive acquisition, but do not
      // attribute a dead-owner takeover to a primary this contender did not remove.
      if (errorCode(error) === "ENOENT") return true
      // A supervisor may still be releasing its exited child's slot. Poll again on a
      // sharing race (EACCES counts as one on Windows only), but keep a POSIX access denial visible.
      if (isUnlinkSharingError(error, currentCandidateFs().isSharingError)) return false
      throw error
    }
    // Record the reclaimed previous owner so consumers that gate on dead-owner evidence (the
    // stranded-git-lock sweep) can prove reclamation after the lock file itself is republished;
    // the proof is bound to the contender's acquisition nonce (omo #10199 r5 MEDIUM 3).
    if (current.record !== null) recordProvenDeadTakeover(lockPath, current.record, contender.nonce)
    return true
  } finally {
    await releaseRecoveryLock(recoveryPath, recoveryRecord)
  }
}
