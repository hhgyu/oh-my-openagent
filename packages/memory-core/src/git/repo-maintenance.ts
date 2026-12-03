import type { GitMaintenanceOptions, GitMaintenanceResult } from "./repo-types"

/** The git calls `runMemoryRepoMaintenance` needs from a repo. */
export interface MaintenanceGit {
  (argv: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<{ readonly stdout: string }>
}

const MAX_PACKS_BEFORE_REPACK = 64

/**
 * Folds transfer packs and packs loose objects outside the commit path. `repack -A -d -l`
 * keeps unreachable packed objects as loose copies rather than pruning them. The loose-objects
 * task and prune-packed only delete copies that are already packed. The caller serializes passes.
 */
export async function runMemoryRepoMaintenance(
  git: MaintenanceGit,
  options: GitMaintenanceOptions,
): Promise<GitMaintenanceResult> {
  const { looseObjects: looseObjectsBefore, packs: packsBefore } = await countObjects(git, options)
  const foldPacks = packsBefore >= MAX_PACKS_BEFORE_REPACK
  if (foldPacks) {
    await git(["repack", "-A", "-d", "-l", "--quiet"], options.timeoutMs, options.signal)
    options.signal?.throwIfAborted()
  }
  if (looseObjectsBefore < options.minLooseObjects) {
    return {
      status: "skipped",
      looseObjects: looseObjectsBefore,
      packsBefore,
      packsAfter: foldPacks ? (await countObjects(git, options)).packs : packsBefore,
    }
  }
  await git(["maintenance", "run", "--task=loose-objects", "--quiet"], options.timeoutMs, options.signal)
  options.signal?.throwIfAborted()
  await git(["prune-packed", "--quiet"], options.timeoutMs, options.signal)
  return { status: "packed", looseObjectsBefore, looseObjectsAfter: (await countObjects(git, options)).looseObjects }
}

async function countObjects(
  git: MaintenanceGit,
  options: Pick<GitMaintenanceOptions, "timeoutMs" | "signal">,
): Promise<{ readonly looseObjects: number; readonly packs: number }> {
  const { stdout } = await git(["count-objects", "-v"], options.timeoutMs, options.signal)
  return {
    looseObjects: Number(/^count: (\d+)$/m.exec(stdout)?.[1] ?? 0),
    packs: Number(/^packs: (\d+)$/m.exec(stdout)?.[1] ?? 0),
  }
}
