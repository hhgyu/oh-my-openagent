// Earlier releases stored a session's goal under the directory of the plugin instance that served it, so a session that
// moved between worktrees left its goal in an older worktree. Adoption finds that goal in any worktree of the project
// and publishes it, with its sidecars, into the project store:
// - candidates are the session directory and `git worktree list` of the project root, never a path inside the OmO
//   home (`<home>/.omo`, which holds the desktop app's live data) and never the home directory itself;
// - sidecars (`.objective-full.txt`, `.history.jsonl`) land first and the goal file is published with an exclusive
//   hard link, so readers never see a partial goal and an existing project goal always wins;
// - the adopted legacy goal file is renamed to `<file>.adopted`, keeping the original for recovery.
import { execFile } from "node:child_process"
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import type { GoalStoreRef } from "./engine"
import { goalStoreFile, physicalPath, samePhysicalPath } from "./store-ref"

const SIDECAR_SUFFIXES = [".objective-full.txt", ".history.jsonl"] as const
const physical = physicalPath

function insideOrEqual(path: string, root: string): boolean {
  const rel = relative(physical(root), physical(path))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

export function isReservedGoalDirectory(directory: string, home: string = homedir()): boolean {
  return samePhysicalPath(directory, home) || insideOrEqual(directory, join(home, ".omo"))
}

export async function projectWorktrees(root: string): Promise<string[]> {
  const output = await new Promise<string>((done) =>
    execFile(
      "git",
      ["-C", root, "worktree", "list", "--porcelain"],
      { windowsHide: true, timeout: 10_000 },
      (error, stdout) => done(error ? "" : String(stdout)),
    ),
  )
  return output
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim())
    .filter((path) => path.length > 0)
}

type Candidate = { readonly baseDir: string; readonly file: string; readonly updatedAt: number }

function candidateAt(baseDir: string, threadId: string): Candidate | undefined {
  const file = goalStoreFile({ baseDir, threadId })
  if (!existsSync(file)) return undefined
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { goal?: { updatedAt?: unknown } }
  const updatedAt = typeof parsed.goal?.updatedAt === "number" ? parsed.goal.updatedAt : 0
  return { baseDir, file, updatedAt }
}

function copyExclusive(from: string, to: string): void {
  try {
    copyFileSync(from, to, constants.COPYFILE_EXCL)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
}

export function adoptLegacyGoal(
  ref: GoalStoreRef,
  legacyBaseDirs: readonly string[],
  home?: string,
): string | undefined {
  const target = goalStoreFile(ref)
  if (existsSync(target)) return undefined
  const seen = new Set<string>([physical(ref.baseDir)])
  const candidates: Candidate[] = []
  for (const baseDir of legacyBaseDirs) {
    const key = physical(baseDir)
    if (seen.has(key) || isReservedGoalDirectory(baseDir, home)) continue
    seen.add(key)
    const candidate = candidateAt(baseDir, ref.threadId)
    if (candidate !== undefined) candidates.push(candidate)
  }
  const newest = candidates.sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (newest === undefined) return undefined
  mkdirSync(ref.baseDir, { recursive: true })
  const stem = (baseDir: string) => goalStoreFile({ baseDir, threadId: ref.threadId }).replace(/\.json$/, "")
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecar = stem(newest.baseDir) + suffix
    if (existsSync(sidecar)) copyExclusive(sidecar, stem(ref.baseDir) + suffix)
  }
  const staged = `${target}.adopting-${process.pid}-${Date.now()}`
  copyFileSync(newest.file, staged)
  try {
    linkSync(staged, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined
    throw error
  } finally {
    rmSync(staged, { force: true })
  }
  renameSync(newest.file, `${newest.file}.adopted`)
  return newest.file
}
