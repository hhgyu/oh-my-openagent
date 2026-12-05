// Earlier releases stored a session's goal under the directory of the plugin instance that served it, so a session that
// moved between worktrees left its goal in an older worktree. Adoption finds that goal in any worktree of the project
// and publishes it, with its sidecars, into the project store:
// - candidates are the session directory and every `git worktree list` entry of the project root, never the home
//   directory or a path inside the OmO home; a git failure is an error (retried), not an empty list;
// - candidates are parsed by the engine's own reader; an unreadable one is skipped and the newest valid goal wins;
// - publication runs under the engine's goal lock on the project store: an existing project goal wins, the sidecars
//   (`.objective-full.txt`, `.history.jsonl`) are copied before the goal is written with the engine's atomic writer,
//   and the adopted legacy goal file is renamed to `<file>.adopted`, keeping the original for recovery.
import { execFile } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs"
import type { EngineGoal, GoalEngine, GoalStoreRef } from "./engine"
import { goalStoreFile, isReservedGoalDirectory, physicalPath } from "./store-ref"

const SIDECAR_SUFFIXES = [".objective-full.txt", ".history.jsonl"] as const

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

type Candidate = { readonly baseDir: string; readonly goal: EngineGoal }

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
    try {
      const goal = await store.readGoal({ baseDir, threadId: ref.threadId })
      if (goal !== null) candidates.push({ baseDir, goal })
    } catch (error) {
      warn(`skipped an unreadable legacy goal in ${baseDir}: ${String(error)}`)
    }
  }
  return candidates.sort((a, b) => (b.goal.updatedAt ?? 0) - (a.goal.updatedAt ?? 0))
}

export async function adoptLegacyGoal(
  store: AdoptionStore,
  ref: GoalStoreRef,
  legacyBaseDirs: readonly string[],
  options: { readonly home?: string; readonly warn?: (message: string) => void } = {},
): Promise<string | undefined> {
  const target = goalStoreFile(ref)
  if (existsSync(target)) return undefined
  const newest = (await readCandidates(store, ref, legacyBaseDirs, options.home, options.warn ?? (() => {})))[0]
  if (newest === undefined) return undefined
  const legacyFile = goalStoreFile({ baseDir: newest.baseDir, threadId: ref.threadId })
  const stem = (file: string) => file.replace(/\.json$/, "")
  return store.withGoalFileLock(ref, async (held) => {
    if (existsSync(target)) return undefined
    mkdirSync(ref.baseDir, { recursive: true })
    for (const suffix of SIDECAR_SUFFIXES) {
      const sidecar = stem(legacyFile) + suffix
      if (existsSync(sidecar)) copyFileSync(sidecar, stem(target) + suffix)
    }
    await held.write(newest.goal)
    renameSync(legacyFile, `${legacyFile}.adopted`)
    return legacyFile
  })
}
