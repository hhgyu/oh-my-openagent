// Earlier releases stored a session's goal under the directory of the plugin instance that served it, so a session that
// moved between worktrees left its goal in an older worktree. Reconciliation moves that goal into the project store:
// - candidates are the `.omo/goal` stores found under the session directory and, for a git project, every
//   `git worktree list` entry of the project root, at any depth (symbolic links, dependency trees and hidden
//   directories other than `.omo` are not entered); roots and stores inside the OmO home are never read;
// - a session is reconciled once, durably: under the engine's goal lock the newest goal by `updatedAt` among the
//   project store and the candidates wins, a replaced project goal is archived with its sidecars under
//   `superseded/<id>-<time>/`, a linked project goal is refused before any read, the adopted
//   legacy file as `<file>.adopted`, and a `<id>.reconciled` marker is written last, so a goal cleared afterwards
//   is never brought back from a leftover legacy copy;
// - sidecars (`.objective-full.txt`, `.history.jsonl`) are copied before the goal is written with the engine's atomic
//   writer; linked goal files and sidecars are never followed, and a linked destination sidecar is unlinked first.
import { execFile } from "node:child_process"
import {
  constants,
  copyFileSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import type { EngineGoal, GoalEngine, GoalStoreRef } from "./engine"
import { goalStoreFile, isReservedGoalDirectory, physicalPath } from "./store-ref"

const SIDECAR_SUFFIXES = [".objective-full.txt", ".history.jsonl"] as const
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(["node_modules", "dist", "build", "target", "vendor"])

export type AdoptionStore = Pick<GoalEngine["store"], "readGoal" | "withGoalFileLock">

export function projectWorktrees(root: string): Promise<string[]> {
  return new Promise((done, fail) =>
    execFile(
      "git",
      ["-C", root, "worktree", "list", "--porcelain"],
      { windowsHide: true, timeout: 10_000 },
      (error, stdout) => {
        if (error) return fail(Error(`git worktree list failed in ${root}: ${error.message}`))
        done(
          String(stdout)
            .split(/\r?\n/)
            .filter((line) => line.startsWith("worktree "))
            .map((line) => line.slice("worktree ".length).trim())
            .filter((path) => path.length > 0),
        )
      },
    ),
  )
}

export async function findGoalStores(
  roots: readonly string[],
  home: string | undefined,
  warn: (message: string) => void,
): Promise<string[]> {
  const stores: string[] = []
  const walk = async (directory: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ""
      if (code === "ENOENT" || code === "ENOTDIR") return
      if (code === "EACCES" || code === "EPERM") return warn(`goal store search skipped ${directory}: ${code}`)
      throw error
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const path = join(directory, entry.name)
      if (entry.name === ".omo") {
        const store = join(path, "goal")
        if (existsSync(store) && !lstatSync(store).isSymbolicLink() && !isReservedGoalDirectory(store, home))
          stores.push(store)
      } else if (!entry.name.startsWith(".") && !SKIPPED_DIRECTORIES.has(entry.name)) await walk(path)
    }
  }
  for (const root of roots) if (!isReservedGoalDirectory(root, home)) await walk(root)
  return stores
}

const isLink = (path: string) => existsSync(path) && lstatSync(path).isSymbolicLink()
const stem = (file: string) => file.replace(/\.json$/, "")

type Candidate = { readonly baseDir: string; readonly file: string; readonly goal: EngineGoal }

async function readCandidates(
  store: AdoptionStore,
  ref: GoalStoreRef,
  legacyBaseDirs: readonly string[],
  home: string | undefined,
  warn: (message: string) => void,
): Promise<Candidate[]> {
  const seen = new Set<string>([physicalPath(ref.baseDir)])
  const candidates: Candidate[] = []
  for (const baseDir of legacyBaseDirs) {
    const key = physicalPath(baseDir)
    if (seen.has(key) || isReservedGoalDirectory(baseDir, home)) continue
    seen.add(key)
    const file = goalStoreFile({ baseDir, threadId: ref.threadId })
    if (!existsSync(file)) continue
    if (isLink(file)) {
      warn(`skipped a linked legacy goal ${file}`)
      continue
    }
    try {
      const goal = await store.readGoal({ baseDir, threadId: ref.threadId })
      if (goal !== null) candidates.push({ baseDir, file, goal })
    } catch (error) {
      warn(`skipped an unreadable legacy goal in ${baseDir}: ${String(error)}`)
    }
  }
  return candidates.sort((a, b) => (b.goal.updatedAt ?? 0) - (a.goal.updatedAt ?? 0))
}

function copySidecar(from: string, to: string): void {
  if (!existsSync(from) || isLink(from)) return
  if (isLink(to)) rmSync(to)
  copyFileSync(from, to)
}

// The replaced project goal and its sidecars move together into a fresh directory under their own names, so the
// archived JSON still resolves its truncated objective; nothing is written through an existing path.
function archiveProjectGoal(ref: GoalStoreRef): string {
  const target = goalStoreFile(ref)
  const archive = join(ref.baseDir, "superseded", `${encodeURIComponent(ref.threadId)}-${Date.now()}-${process.pid}`)
  mkdirSync(archive, { recursive: true })
  const archived = goalStoreFile({ baseDir: archive, threadId: ref.threadId })
  copyFileSync(target, archived, constants.COPYFILE_EXCL)
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecar = stem(target) + suffix
    if (existsSync(sidecar) && !isLink(sidecar)) renameSync(sidecar, stem(archived) + suffix)
    else if (isLink(sidecar)) rmSync(sidecar)
  }
  return archive
}

export function reconciledMarker(ref: GoalStoreRef): string {
  return `${stem(goalStoreFile(ref))}.reconciled`
}

export async function adoptLegacyGoal(
  store: AdoptionStore,
  ref: GoalStoreRef,
  legacyBaseDirs: readonly string[],
  options: { readonly home?: string; readonly warn?: (message: string) => void } = {},
): Promise<string | undefined> {
  if (existsSync(reconciledMarker(ref))) return undefined
  const candidates = await readCandidates(store, ref, legacyBaseDirs, options.home, options.warn ?? (() => {}))
  const newest = candidates[0]
  if (newest === undefined) return undefined
  const target = goalStoreFile(ref)
  return store.withGoalFileLock(ref, async (held) => {
    if (existsSync(reconciledMarker(ref))) return undefined
    mkdirSync(ref.baseDir, { recursive: true })
    if (isLink(target)) throw Error(`the project goal ${target} is a link; refusing to read or replace it`)
    const current = await store.readGoal(ref)
    let adopted: string | undefined
    if (current === null || (newest.goal.updatedAt ?? 0) > (current.updatedAt ?? 0)) {
      if (current !== null) archiveProjectGoal(ref)
      for (const suffix of SIDECAR_SUFFIXES) {
        const destination = stem(target) + suffix
        if (isLink(destination)) rmSync(destination)
        if (existsSync(stem(newest.file) + suffix)) copySidecar(stem(newest.file) + suffix, destination)
        else if (existsSync(destination)) rmSync(destination)
      }
      held.assertHeld()
      await held.write(newest.goal)
      renameSync(newest.file, `${newest.file}.adopted`)
      adopted = newest.file
    }
    writeFileSync(reconciledMarker(ref), `${JSON.stringify({ adopted: adopted ?? null, at: Date.now() })}\n`)
    return adopted
  })
}
