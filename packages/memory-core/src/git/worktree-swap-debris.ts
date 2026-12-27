import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"

import { lstat, mkdir, readdir, rename, rmdir, unlink } from "../fs/resilient"
import { GitBusyError } from "./errors"
import { resolveCommonGitDir } from "./git-dir"
import { errorCode, restoreMovedWorktreeFile } from "./path-state-files"
import { parsePorcelainPath } from "./porcelain"
import { isSwapOwnerGone, parseSwapName, type SwapName } from "./swap-names"

// A process that dies inside a worktree swap leaves path-state-files' private names behind, which
// keeps the repository dirty and so refuses every later write. A note returns to its missing target
// and other private names move under .git/omo-swap-recovered. A path that someone else may have
// taken is only ever removed by calls that fail on anything but our reservation.

const RESERVATION_MARKER = ".omo-reservation"

export interface SettleHooks {
  readonly beforeRemoveReservation?: (target: string) => Promise<void>
}

interface SwapEntry extends SwapName {
  readonly path: string
  readonly target: string
}

/**
 * Callers hold the memory-write lock. Returns whether any leftover was settled; one that is left stays
 * in the status, so the write that asked is refused with its path.
 */
export async function settleStrandedWorktreeSwaps(
  root: string,
  porcelain: string,
  hooks: SettleHooks = {},
): Promise<boolean> {
  let settled = false
  for (const entries of swapsByTarget(porcelain).values()) {
    // A name belongs to the process it carries; while that one may be running it is in use.
    const gone = await Promise.all(entries.map(isSwapOwnerGone))
    if (gone.includes(false)) continue
    if (await settleTarget(root, entries, hooks)) settled = true
  }
  return settled
}

/** A swap still running dirties the status only until it ends, so it must not read as foreign state. */
export async function assertNoLiveWorktreeSwap(porcelain: string): Promise<void> {
  for (const entries of swapsByTarget(porcelain).values()) {
    for (const entry of entries) {
      if (!(await isSwapOwnerGone(entry))) throw new GitBusyError(`A memory write is still in progress: ${entry.path}`)
    }
  }
}

function swapsByTarget(porcelain: string): Map<string, SwapEntry[]> {
  const found = new Map<string, SwapEntry>()
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.startsWith("?? ")) continue
    const segments = parsePorcelainPath(line)?.split("/") ?? []
    for (const [index, segment] of segments.entries()) {
      const swap = parseSwapName(segment)
      if (swap === undefined) continue
      const parents = segments.slice(0, index)
      const path = [...parents, segment].join("/")
      found.set(path, { ...swap, path, target: [...parents, swap.name].join("/") })
      break
    }
  }
  const targets = new Map<string, SwapEntry[]>()
  for (const entry of found.values()) targets.set(entry.target, [...(targets.get(entry.target) ?? []), entry])
  return targets
}

async function settleTarget(root: string, entries: readonly SwapEntry[], hooks: SettleHooks): Promise<boolean> {
  // A claimed file was put at the target after the move, so it is newer than the moved one.
  const claimed = entries.filter((entry) => entry.kind === "reserved-")
  const moved = entries.filter((entry) => entry.kind === "moved-")
  const [first] = [...claimed, ...moved]
  if (first !== undefined && !(await clearTarget(join(root, first.target), hooks))) return false
  let settled = false
  for (const entry of [...claimed, ...moved]) {
    if (await restore(root, entry)) settled = true
    else if (await settleUnrestored(root, entry)) settled = true
  }
  for (const entry of entries) {
    if (entry.kind !== "temporary") continue
    await preserve(root, entry.path)
    settled = true
  }
  return settled
}

/** False when something other than a removable reservation is at the target and must be left alone. */
async function clearTarget(target: string, hooks: SettleHooks): Promise<boolean> {
  const found = await inspect(target)
  if (found === "missing" || found === "file") return true
  if (found === "folder") return false
  await hooks.beforeRemoveReservation?.(target)
  return await removeReservation(target)
}

// A folder found under a private name is a reservation or someone's folder claimed from the target.
async function settleUnrestored(root: string, entry: SwapEntry): Promise<boolean> {
  const path = join(root, entry.path)
  const found = await inspect(path)
  if (found === "reservation") return await removeReservation(path)
  if (found !== "file") return false
  await preserve(root, entry.path)
  return true
}

async function restore(root: string, entry: SwapEntry): Promise<boolean> {
  try {
    if (!(await lstat(join(root, entry.path))).isFile()) return false
    return await restoreMovedWorktreeFile(root, entry.target, join(root, entry.path))
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false
    throw error
  }
}

async function inspect(path: string): Promise<"missing" | "file" | "reservation" | "folder"> {
  try {
    if (!(await lstat(path)).isDirectory()) return "file"
    return (await readdir(path)).every((name) => name === RESERVATION_MARKER) ? "reservation" : "folder"
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "missing"
    throw error
  }
}

// unlink reaches only a marker inside a folder and rmdir only an empty folder, so neither can take a
// file or a filled folder that appeared at this path since it was inspected.
async function removeReservation(path: string): Promise<boolean> {
  try {
    await unlink(join(path, RESERVATION_MARKER))
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return refused(error)
  }
  try {
    await rmdir(path)
    return true
  } catch (error) {
    // Windows answers ENOENT for rmdir of a file.
    if (errorCode(error) === "ENOENT") return (await inspect(path)) === "missing"
    return refused(error)
  }
}

function refused(error: unknown): false {
  if (["ENOTDIR", "ENOTEMPTY", "EEXIST", "EPERM", "EACCES", "EBUSY"].includes(errorCode(error) ?? "")) return false
  throw error
}

export async function preserve(root: string, path: string, keptAs: string = path): Promise<string | undefined> {
  const destination = join(resolveCommonGitDir(root), "omo-swap-recovered", randomUUID(), keptAs)
  await mkdir(dirname(destination), { recursive: true })
  try {
    await rename(join(root, path), destination)
    return destination
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
    return undefined
  }
}
