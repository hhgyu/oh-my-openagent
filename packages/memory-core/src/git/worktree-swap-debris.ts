import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"

import { lstat, mkdir, readdir, rename } from "../fs/resilient"
import { getPidLiveness } from "../locks/process-identity"
import { resolveCommonGitDir } from "./git-dir"
import { errorCode, restoreMovedWorktreeFile } from "./path-state-files"
import { parsePorcelainPath } from "./porcelain"

// A process that dies inside a worktree swap leaves path-state-files' private names behind, which
// keeps the repository dirty and so refuses every later write. Nothing here deletes content: a
// note returns to its missing target, and everything else moves under .git/omo-swap-recovered.

const SWAP_NAME = /^\.(.+)\.omo-(moved-|reserved-)?(\d+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const RESERVATION_MARKER = ".omo-reservation"

interface SwapEntry {
  readonly path: string
  readonly target: string
  readonly kind: "reserved-" | "moved-" | "temporary"
  readonly pid: number
}

/** Callers hold the memory-write lock. Returns whether any leftover was settled. */
export async function settleStrandedWorktreeSwaps(root: string, porcelain: string): Promise<boolean> {
  let settled = false
  for (const entries of swapsByTarget(porcelain).values()) {
    // A name belongs to the process it carries; while that one may be running it is in use.
    if (entries.some((entry) => entry.pid === process.pid || getPidLiveness(entry.pid) !== "dead")) continue
    await settleTarget(root, entries)
    settled = true
  }
  return settled
}

function swapsByTarget(porcelain: string): Map<string, SwapEntry[]> {
  const found = new Map<string, SwapEntry>()
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.startsWith("?? ")) continue
    const segments = parsePorcelainPath(line)?.split("/") ?? []
    for (const [index, segment] of segments.entries()) {
      const match = SWAP_NAME.exec(segment)
      if (match === null) continue
      const [, name = "", kind, pid] = match
      const parents = segments.slice(0, index)
      const path = [...parents, segment].join("/")
      found.set(path, {
        path,
        target: [...parents, name].join("/"),
        kind: kind === "moved-" || kind === "reserved-" ? kind : "temporary",
        pid: Number(pid),
      })
      break
    }
  }
  const targets = new Map<string, SwapEntry[]>()
  for (const entry of found.values()) targets.set(entry.target, [...(targets.get(entry.target) ?? []), entry])
  return targets
}

async function settleTarget(root: string, entries: readonly SwapEntry[]): Promise<void> {
  // A claimed file was put at the target after the move, so it is newer than the moved one.
  const claimed = entries.filter((entry) => entry.kind === "reserved-")
  const moved = entries.filter((entry) => entry.kind === "moved-")
  const [first] = [...claimed, ...moved]
  if (first !== undefined && (await isReservation(join(root, first.target)))) await preserve(root, first.target)
  for (const entry of [...claimed, ...moved]) {
    if (!(await restore(root, entry))) await preserve(root, entry.path)
  }
  for (const entry of entries) {
    if (entry.kind === "temporary") await preserve(root, entry.path)
  }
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

async function isReservation(target: string): Promise<boolean> {
  try {
    if (!(await lstat(target)).isDirectory()) return false
    return (await readdir(target)).every((name) => name === RESERVATION_MARKER)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false
    throw error
  }
}

async function preserve(root: string, path: string): Promise<void> {
  const destination = join(resolveCommonGitDir(root), "omo-swap-recovered", randomUUID(), path)
  await mkdir(dirname(destination), { recursive: true })
  try {
    await rename(join(root, path), destination)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
}
