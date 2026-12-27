import { randomUUID } from "node:crypto"
import { dirname, join, relative, sep } from "node:path"

import { appendFile, lstat, mkdir, readFile, readdir, rename } from "../fs/resilient"
import { GitBusyError, GitError } from "./errors"
import { resolveCommonGitDir } from "./git-dir"
import type { GitPathStateStore } from "./path-state"
import { errorCode, restoreMovedWorktreeFile } from "./path-state-files"
import { parsePorcelainPath } from "./porcelain"
import { retryableWhenHeld } from "./retryable"
import { isSwapOwnerGone, parseSwapName, type SwapName } from "./swap-names"

// A process that dies inside a worktree swap leaves path-state-files' private names behind, which
// keeps the repository dirty and so refuses every later write. A note returns to its missing target.
// What leaves the worktree moves under .git/omo-swap-recovered and is never deleted; bytes found
// nowhere else stay where the user sees them.

const RESERVATION_MARKER = ".omo-reservation"
// A writer that died while creating its marker leaves it empty.
const MARKER_CONTENT = /^([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/

export interface SettleHooks {
  readonly beforeRemoveReservation?: (target: string) => Promise<void>
  readonly afterClaimReservation?: (claimed: string) => Promise<void>
}

export interface SwapRepo {
  readonly dir: string
  readonly pathState: Pick<GitPathStateStore, "holdsBytes">
}

interface SwapEntry extends SwapName {
  readonly path: string
  readonly target: string
}

/**
 * Callers hold the memory-write lock. Returns whether any leftover was settled; one that is left stays
 * in the status, so the write that asked is refused with its path.
 */
export function settleStrandedWorktreeSwaps(
  repo: SwapRepo,
  porcelain: string,
  hooks: SettleHooks = {},
): Promise<boolean> {
  return retryableWhenHeld(async () => {
    let settled = false
    for (const entries of swapsByTarget(porcelain).values()) {
      // A name belongs to the process it carries; while that one may be running it is in use.
      const gone = await Promise.all(entries.map(isSwapOwnerGone))
      if (gone.includes(false)) continue
      if (await settleTarget(repo, entries, hooks)) settled = true
    }
    return settled
  })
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

async function settleTarget(repo: SwapRepo, entries: readonly SwapEntry[], hooks: SettleHooks): Promise<boolean> {
  const files: SwapEntry[] = []
  const reservations: SwapEntry[] = []
  // A claimed file was put at the target after the move, so it is newer and returns first.
  for (const kind of ["reserved-", "moved-"] as const) {
    for (const entry of entries) {
      if (entry.kind !== kind) continue
      const found = await inspect(join(repo.dir, entry.path))
      if (found === "file") files.push(entry)
      if (found === "reservation") reservations.push(entry)
    }
  }
  const [first] = files
  if (first !== undefined && !(await clearTarget(repo.dir, first.target, hooks))) return false
  let settled = false
  for (const entry of files) {
    if (await restoreMovedWorktreeFile(repo.dir, entry.target, join(repo.dir, entry.path))) settled = true
    else if (await isHeldElsewhere(repo, entry)) {
      await moveUnderGitDir(repo.dir, entry.path)
      settled = true
    }
  }
  for (const entry of reservations) {
    if (await retireReservation(repo.dir, entry.path, hooks)) settled = true
  }
  for (const entry of entries) {
    if (entry.kind !== "temporary") continue
    await moveUnderGitDir(repo.dir, entry.path)
    settled = true
  }
  return settled
}

/** False when something other than our reservation or a file is at the target and must be left alone. */
async function clearTarget(root: string, path: string, hooks: SettleHooks): Promise<boolean> {
  const target = join(root, path)
  const found = await inspect(target)
  if (found === "missing" || found === "file") return true
  if (found === "folder" || found === "other") return false
  await hooks.beforeRemoveReservation?.(target)
  return await retireReservation(root, path, hooks)
}

/** Moving such a copy hides nothing: the target, the index or HEAD still has the same bytes. */
async function isHeldElsewhere(repo: SwapRepo, entry: SwapEntry): Promise<boolean> {
  const content = await readFile(join(repo.dir, entry.path))
  const target = join(repo.dir, entry.target)
  if ((await inspect(target)) === "file" && content.equals(await readFile(target))) return true
  return await repo.pathState.holdsBytes(entry.target, content)
}

async function inspect(path: string): Promise<"missing" | "file" | "reservation" | "folder" | "other"> {
  try {
    const status = await lstat(path)
    // A symlink, FIFO or device is never read: reading a FIFO blocks.
    if (!status.isDirectory()) return status.isFile() ? "file" : "other"
    const names = await readdir(path)
    if (names.length === 0) return "reservation"
    if (names.length > 1 || names[0] !== RESERVATION_MARKER) return "folder"
    const marker = join(path, RESERVATION_MARKER)
    if (!(await lstat(marker)).isFile()) return "folder"
    return MARKER_CONTENT.test(await readFile(marker, "utf8")) ? "reservation" : "folder"
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "missing"
    throw error
  }
}

// The whole folder is moved first and judged under a name nobody else writes to. One that turns out
// to hold anything else goes back, unless its name was taken meanwhile.
async function retireReservation(root: string, path: string, hooks: SettleHooks): Promise<boolean> {
  const claimed = await moveUnderGitDir(root, path)
  if (claimed === undefined) return true
  await hooks.afterClaimReservation?.(claimed)
  const found = await inspect(claimed)
  if (found === "reservation") return true
  if (found === "file" && (await restoreMovedWorktreeFile(root, path, claimed))) return false
  if ((found === "folder" || found === "other") && (await inspect(join(root, path))) === "missing") {
    await rename(claimed, join(root, path))
    return false
  }
  throw new GitError(`${path} was taken again while an interrupted write was cleared; kept ${claimed}`)
}

async function moveUnderGitDir(root: string, path: string): Promise<string | undefined> {
  const destination = join(resolveCommonGitDir(root), "omo-swap-recovered", randomUUID(), path)
  await mkdir(dirname(destination), { recursive: true })
  try {
    await rename(join(root, path), destination)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined
    throw error
  }
  return destination
}

/** Puts a file next to its note under a name git ignores, so the user sees it and no write commits it. */
export async function keepBesideNote(root: string, file: string, path: string): Promise<string> {
  const destination = `${join(root, path)}.omo-recovered-${randomUUID()}`
  await ignoreExactPath(root, destination)
  await rename(file, destination)
  return destination
}

// Anchored and literal: a copy the user makes anywhere else stays visible.
async function ignoreExactPath(root: string, file: string): Promise<void> {
  const line = `/${relative(root, file)
    .split(sep)
    .join("/")
    .replace(/[\\*?[]/g, "\\$&")}`
  const exclude = join(resolveCommonGitDir(root), "info", "exclude")
  let current = ""
  try {
    current = await readFile(exclude, "utf8")
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
  if (current.split(/\r?\n/).includes(line)) return
  await mkdir(dirname(exclude), { recursive: true })
  await appendFile(exclude, `${current === "" || current.endsWith("\n") ? "" : "\n"}${line}\n`)
}
