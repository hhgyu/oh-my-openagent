// Earlier releases stored a session's goal under the directory of the plugin instance that served it, so a session that
// moved between worktrees left its goal in an older worktree. Reconciliation moves that goal into the project store:
// - candidates are the `.omo/goal` stores found under the session directory and, for a git project, every
//   `git worktree list` entry of the project root, at any depth; symbolic links, `.git`, `node_modules` and any
//   directory inside the OmO home are never entered, so no directory a session could have worked in is pruned by
//   name, and roots and stores inside the OmO home are never read;
// - a session is reconciled once, durably: under the engine's goal lock the newest goal by `updatedAt` among the
//   project store and the candidates wins, a replaced project goal is archived with its sidecars under
//   `superseded/<id>-<time>/`, a linked project goal is refused before any read, the adopted
//   legacy file as `<file>.adopted`, and a `<id>.reconciled` marker is written last, so a goal cleared afterwards
//   is never brought back from a leftover legacy copy;
// - the winning goal is written with the engine's atomic writer and its sidecars (`.objective-full.txt`,
//   `.history.jsonl`) are copied after it; an attempt that stopped in between is resumed before the marker is written;
//   a linked goal file or sidecar on either side is refused and leaves the session unreconciled.
import { execFile } from "node:child_process"
import {
  closeSync,
  constants,
  copyFileSync,
  type Dirent,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs"
import { readdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, sep } from "node:path"
import type { EngineGoal, GoalEngine, GoalStoreRef } from "./engine"
import {
  foldedPath,
  goalStoreFile,
  isReservedGoalDirectory,
  isInsideOmoHome,
  isSearchableUnreadableDirectory,
  physicalPath,
  resolvedPathAsync,
} from "./store-ref"

const SIDECAR_SUFFIXES = [".objective-full.txt", ".history.jsonl"] as const
// Git internals and installed dependency trees are never a session's working directory.
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([".git", "node_modules"])
const READDIR_CONCURRENCY = 32

export type AdoptionStore = Pick<GoalEngine["store"], "readGoal" | "withGoalFileLock">

export function projectWorktrees(root: string): Promise<string[]> {
  return new Promise((done, fail) =>
    execFile(
      "git",
      ["-C", root, "worktree", "list", "--porcelain", "-z"],
      { windowsHide: true, timeout: 10_000 },
      (error, stdout) => {
        if (error) return fail(Error(`git worktree list failed in ${root}: ${error.message}`))
        // NUL-separated fields keep a worktree path verbatim, including newlines and surrounding spaces.
        done(
          String(stdout)
            .split("\0")
            .filter((field) => field.startsWith("worktree "))
            .map((field) => field.slice("worktree ".length))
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
  const homeDirectory = home ?? homedir()
  // Each directory and the home paths are resolved with async realpath inside the directory's read slot, and the
  // directory is read through its resolved path, so the reserved check judges the current targets as the serial walk
  // did, without the per-directory synchronous realpath that blocked the event loop for over a minute on a large
  // checkout. Resolution failures reject the search except for vanished or proven unreadable directories.
  // Sibling subtrees are read concurrently and joined in directory order, so the result order is the depth-first
  // order of a serial walk. Resolved paths keep
  // their case and are compared exactly; only the reserved check folds case.
  const locateDirectory = async (
    directory: string,
    resolveMissing?: (directory: string) => Promise<string>,
  ): Promise<{ readonly real: string } | "reserved" | "unread"> => {
    const [real, homeReal] = await Promise.all([
      realpath(directory).catch(async (error: unknown) => {
        if (!(error instanceof Error) || !("code" in error)) throw error
        if (error.code === "ENOENT" && resolveMissing) return resolveMissing(directory)
        // Bun's Darwin realpath opens the directory for reading before it can resolve the path.
        if (
          process.platform !== "win32" &&
          error.code === "EACCES" &&
          (await isSearchableUnreadableDirectory(directory))
        ) {
          warn(`goal store search skipped ${directory}: ${error.code}`)
          return undefined
        }
        throw error
      }),
      resolvedPathAsync(homeDirectory),
    ])
    if (real === undefined) return "unread"
    if (foldedPath(real) === foldedPath(homeReal)) return "reserved"
    const omoHomeReal = await resolvedPathAsync(join(homeDirectory, ".omo"))
    return isInsideOmoHome(foldedPath(real), foldedPath(omoHomeReal)) ? "reserved" : { real }
  }
  type Listing = { readonly real: string; readonly entries: Dirent[] } | "reserved" | "unread"
  let reading = 0
  const queued: (() => void)[] = []
  const list = async (directory: string): Promise<Listing> => {
    if (reading < READDIR_CONCURRENCY) reading++
    else await new Promise<void>((resume) => queued.push(resume))
    try {
      let real: string
      try {
        const location = await locateDirectory(directory)
        if (typeof location === "string") return location
        real = location.real
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "unread"
        throw error
      }
      try {
        return { real, entries: await readdir(real, { withFileTypes: true }) }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? ""
        if (code === "ENOENT" || code === "ENOTDIR") return "unread"
        if (code === "EACCES" || code === "EPERM") {
          warn(`goal store search skipped ${directory}: ${code}`)
          return "unread"
        }
        throw error
      }
    } finally {
      const next = queued.shift()
      if (next) next()
      else reading--
    }
  }
  const walked: string[] = []
  const unread = new Set<string>()
  // A root inside an earlier root was already read through it unless the earlier root itself, or a skipped, reserved
  // or unreadable directory between them, was not read.
  const covered = (real: string) =>
    walked.some((outer) => {
      if (unread.has(outer)) return false
      if (real === outer) return true
      const prefix = outer.endsWith(sep) ? outer : outer + sep
      if (!real.startsWith(prefix)) return false
      let current = outer
      return real
        .slice(prefix.length)
        .split(sep)
        .every((segment) => {
          current = join(current, segment)
          return !unread.has(current) && !SKIPPED_DIRECTORIES.has(segment) && !isReservedGoalDirectory(current, home)
        })
    })
  const ownStore = (omo: string): string[] => {
    if (isReservedGoalDirectory(omo, home)) return []
    const store = join(omo, "goal")
    return existsSync(store) && !lstatSync(store).isSymbolicLink() && !isReservedGoalDirectory(store, home)
      ? [store]
      : []
  }
  const walk = async (directory: string, expected: string): Promise<string[]> => {
    const listed = await list(directory)
    if (listed === "reserved") return []
    if (listed === "unread") {
      unread.add(expected)
      return []
    }
    const { real, entries } = listed
    const subtrees = await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isDirectory() || SKIPPED_DIRECTORIES.has(entry.name)) return []
        const path = join(directory, entry.name)
        const childReal = join(real, entry.name)
        const own = entry.name === ".omo" ? ownStore(path) : []
        if (walked.includes(childReal) && !unread.has(childReal)) return own
        return [...own, ...(await walk(path, childReal))]
      }),
    )
    return subtrees.flat()
  }
  const stores: string[] = []
  for (const root of roots) {
    const location = await locateDirectory(root, resolvedPathAsync)
    if (typeof location === "string" || covered(location.real)) continue
    const { real } = location
    walked.push(real)
    stores.push(...(await walk(root, real)))
  }
  return stores
}

// lstat, not existsSync: a dangling link must still count as a link.
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}
const stem = (file: string) => file.replace(/\.json$/, "")

// A stored record is a goal or a persisted clear (`{ goal: null }`, written by `/goal clear`). Records are ordered by
// when their file was last written, in whole seconds: the engine's `updatedAt` can run ahead of the wall clock (each
// accounting write advances it by at least a second), so it cannot be compared with a clear. Within one second a
// clear wins, so a cleared goal is never brought back.
type Candidate = {
  readonly baseDir: string
  readonly file: string
  readonly goal: EngineGoal | null
  readonly at: number
}

const recordTime = (file: string) => Math.floor(statSync(file).mtimeMs / 1000)
const isNewer = (a: { at: number; clear: boolean }, b: { at: number; clear: boolean }) =>
  a.at > b.at || (a.at === b.at && a.clear && !b.clear)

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
    if (isLink(baseDir) || isLink(dirname(baseDir))) {
      warn(`skipped a linked legacy goal store ${baseDir}`)
      continue
    }
    const file = goalStoreFile({ baseDir, threadId: ref.threadId })
    if (!existsSync(file)) continue
    if (isLink(file)) {
      warn(`skipped a linked legacy goal ${file}`)
      continue
    }
    try {
      const goal = await store.readGoal({ baseDir, threadId: ref.threadId })
      candidates.push({ baseDir, file, goal, at: recordTime(file) })
    } catch (error) {
      warn(`skipped an unreadable legacy goal in ${baseDir}: ${String(error)}`)
    }
  }
  return candidates.sort((a, b) => b.at - a.at || Number(b.goal === null) - Number(a.goal === null))
}

// The replaced project goal and its sidecars are copied together into a fresh directory under their own names, so the
// archived JSON still resolves its truncated objective; nothing is written through an existing path, and the live
// files stay in place until the new goal is written.
function archiveProjectGoal(ref: GoalStoreRef, home: string | undefined): string {
  const target = goalStoreFile(ref)
  const parent = join(ref.baseDir, "superseded")
  if (isLink(parent) || isReservedGoalDirectory(parent, home))
    throw Error(`the goal archive ${parent} is a link or inside the OmO home; refusing to write there`)
  mkdirSync(parent, { recursive: true })
  const archive = join(parent, `${encodeURIComponent(ref.threadId)}-${Date.now()}-${process.pid}`)
  mkdirSync(archive)
  const archived = goalStoreFile({ baseDir: archive, threadId: ref.threadId })
  copyFileSync(target, archived, constants.COPYFILE_EXCL)
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecar = stem(target) + suffix
    if (existsSync(sidecar)) copyFileSync(sidecar, stem(archived) + suffix, constants.COPYFILE_EXCL)
  }
  return archive
}

// Written to a private temp file, flushed, then renamed over the marker path: a crash leaves the old state or the new
// marker, and the rename replaces a link at that path instead of writing through it.
function writeMarker(path: string, content: unknown): void {
  const staged = `${path}.${process.pid}.${Date.now()}.tmp`
  const fd = openSync(staged, "wx", 0o600)
  try {
    writeSync(fd, `${JSON.stringify(content)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(staged, path)
}

export function refuseLinkedGoalFiles(ref: GoalStoreRef, home?: string): void {
  if (isReservedGoalDirectory(ref.baseDir, home))
    throw Error(`the project goal store ${ref.baseDir} resolves inside the OmO home; refusing to use it`)
  const target = goalStoreFile(ref)
  for (const path of [target, reconciledMarker(ref), ...SIDECAR_SUFFIXES.map((suffix) => stem(target) + suffix)])
    if (isLink(path)) throw Error(`the project goal file ${path} is a link; refusing to read or replace it`)
}

function reconciledMarker(ref: GoalStoreRef): string {
  return `${stem(goalStoreFile(ref))}.reconciled`
}

export async function adoptLegacyGoal(
  store: AdoptionStore,
  ref: GoalStoreRef,
  legacyBaseDirs: readonly string[],
  options: { readonly home?: string; readonly warn?: (message: string) => void } = {},
): Promise<string | undefined> {
  const target = goalStoreFile(ref)
  const refuseLinks = () => refuseLinkedGoalFiles(ref, options.home)
  refuseLinks()
  if (existsSync(reconciledMarker(ref))) return undefined
  const candidates = await readCandidates(store, ref, legacyBaseDirs, options.home, options.warn ?? (() => {}))
  const newest = candidates[0]
  if (newest === undefined) return undefined
  // Checked again after the candidate reads and with no await before the lock is taken, so a store directory moved
  // into the OmO home during those reads gets no lock file.
  refuseLinks()
  return store.withGoalFileLock(ref, async (held) => {
    refuseLinks()
    if (existsSync(reconciledMarker(ref))) return undefined
    mkdirSync(ref.baseDir, { recursive: true })
    const current = await store.readGoal(ref)
    const currentRecord = existsSync(target)
      ? { at: recordTime(target), clear: current === null }
      : { at: Number.NEGATIVE_INFINITY, clear: false }
    let adopted: string | undefined
    // The same goal already in the project store means an earlier attempt wrote it and stopped before its sidecars
    // landed: finish that publication instead of treating it as reconciled.
    const resuming = current !== null && newest.goal !== null && current.id === newest.goal.id
    if (resuming || isNewer({ at: newest.at, clear: newest.goal === null }, currentRecord)) {
      held.assertHeld()
      if (newest.goal === null) {
        // The clear is persisted at the project path before its source is retired, so an interrupted publication
        // still finds it there and never adopts an older goal in its place.
        if (current !== null) archiveProjectGoal(ref, options.home)
        await held.write(null)
      } else {
        for (const suffix of SIDECAR_SUFFIXES)
          if (isLink(stem(newest.file) + suffix))
            throw Error(`the legacy goal sidecar ${stem(newest.file) + suffix} is a link; refusing to adopt it`)
        if (current !== null && !resuming) archiveProjectGoal(ref, options.home)
        if (!resuming) await held.write(newest.goal)
        for (const suffix of SIDECAR_SUFFIXES) {
          const destination = stem(target) + suffix
          if (existsSync(stem(newest.file) + suffix)) copyFileSync(stem(newest.file) + suffix, destination)
          else if (existsSync(destination)) rmSync(destination)
        }
      }
      renameSync(newest.file, `${newest.file}.adopted`)
      adopted = newest.file
    }
    writeMarker(reconciledMarker(ref), { adopted: adopted ?? null, at: Date.now() })
    return adopted
  })
}
