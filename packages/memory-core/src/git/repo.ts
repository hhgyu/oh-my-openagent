import { existsSync } from "../fs/resilient"
import { mkdir, readFileSync, rm, writeFile } from "../fs/resilient"
import { dirname, join } from "node:path"
import { withGitLockRetry, withSerializedGitConfigMutation } from "./config-lock"
import { NO_AUTO_MAINTENANCE } from "./no-auto-maintenance"
import { StrandedGitLockError, sweepStrandedGitLockFiles, withStrandedGitLockRecovery } from "./repo-lock-sweep"
import { DirtyRepoError, NoEffectiveChangesError } from "./errors"
import { commitJudgedByOutcome } from "./commit-outcome"
import { createNodeGitExec, type GitExec, type GitExecResult } from "./exec"
import { migrateRegisteredMemoryHooks } from "./hook-migration"
import { describeDirtyMarkdownEncodingIssues } from "./porcelain"
import { GitPathStateStore } from "./path-state"
import { authorFlags, commandError, normalizePathspecs, normalizeSeedPath } from "./repo-arguments"
import { verifyRootTree } from "./root-tree-availability"
import { runMemoryRepoMaintenance } from "./repo-maintenance"
import { ensureRepoConfigDefaults, repairOwnerOnly } from "./repo-config-defaults"
import { PathCommitTimes } from "./repo-commit-times"
import { GitRevisionReads } from "./repo-revision-reads"
import { assertNoUnrelatedChanges, porcelainProvesPathChanges } from "./repo-status"
import { settlePendingRollback } from "./pending-rollback"
import { settleStrandedWorktreeSwaps } from "./worktree-swap-debris"
import { assertNoSecretLikeStaging } from "./repo-secret-staging"
import { withSerializedGitWorktreeMutation } from "./worktree-mutation-queue"
import type {
  GitCommitAuthor,
  GitCommitResult,
  GitLogOptions,
  GitMaintenanceOptions,
  GitMaintenanceResult,
  GitMemoryRepoOptions,
  GitMergeOptions,
  GitTreeBlobEntry,
  GitTreeSizedEntry,
  InitializeGitRepoOptions,
  MemoryCommit,
} from "./repo-types"

export type {
  GitCommitAuthor,
  GitCommitResult,
  GitLogOptions,
  GitMaintenanceOptions,
  GitMaintenanceResult,
  GitMemoryRepoOptions,
  GitMergeOptions,
  GitSeedFile,
  GitTreeBlobEntry,
  GitTreeSizedEntry,
  InitializeGitRepoOptions,
  MemoryCommit,
} from "./repo-types"

const GIT_TIMEOUT_MS = 30_000
// `git commit` runs the memory hooks (secret screening, frontmatter checks, the mirror push) on
// top of the write itself, and on a loaded host that took longer than GIT_TIMEOUT_MS: the commit
// was killed after updating HEAD and stranded HEAD.lock (omo #10199 field incident). A commit
// therefore gets a larger budget, and a timed-out commit is still judged by what landed.
const COMMIT_TIMEOUT_MS = 120_000
const INITIAL_COMMIT = "chore: initialize local memory"
const EMPTY_INITIAL_COMMIT = "chore: initialize empty local memory"
// git commit/merge end with `git maintenance run --auto --detach`, which can start a background
// gc (cruft pack + prune of loose objects) that races the next writer and readers outside every
// memory lock (omo #10177). Packing belongs to `maintain()` under the maintenance lock only.
export { NO_AUTO_MAINTENANCE } from "./no-auto-maintenance"

function headFileNamesMain(dir: string): boolean {
  try {
    return /^ref: refs\/heads\/main\r?\n?$/.test(readFileSync(join(dir, ".git", "HEAD"), "utf8"))
  } catch (error) {
    if (error instanceof Error && "code" in error) return false
    throw error
  }
}

export class GitMemoryRepo {
  readonly dir: string
  readonly agentId: string
  readonly pathState: GitPathStateStore
  private readonly exec: GitExec
  private readonly hookInstaller: (dir: string) => void | Promise<void>
  private readonly reads: GitRevisionReads
  private readonly commitTimes: PathCommitTimes
  private readonly commitTimeoutMs: number
  private readonly listings = new WeakMap<readonly string[], string>()

  constructor(options: GitMemoryRepoOptions) {
    this.dir = options.dir
    this.agentId = options.agentId
    this.exec = options.exec ?? createNodeGitExec()
    this.pathState = new GitPathStateStore(this.dir, this.exec)
    this.hookInstaller = options.installHooks ?? migrateRegisteredMemoryHooks
    this.commitTimeoutMs = options.commitTimeoutMs ?? COMMIT_TIMEOUT_MS
    this.reads = new GitRevisionReads({
      dir: this.dir,
      run: (argv, timeoutMs) => this.git(argv, timeoutMs),
      result: (argv, stdin) => this.gitResult(argv, stdin),
    })
    this.commitTimes = new PathCommitTimes(
      this.dir,
      { run: (argv, timeoutMs) => this.git(argv, timeoutMs), result: (argv, stdin) => this.gitResult(argv, stdin) },
      (revision) => this.reads.lsTree(revision),
    )
  }

  async init(options: InitializeGitRepoOptions = {}): Promise<string> {
    await mkdir(this.dir, { recursive: true })
    const fresh = !existsSync(join(this.dir, ".git"))
    if (fresh) {
      // Git 2.28+ names the branch at init; an older git (or a ref backend whose HEAD file is a stub) still
      // gets the explicit symbolic-ref, so HEAD always ends on main.
      await withGitLockRetry(() => this.git(["-c", "init.defaultBranch=main", "init", "--template="]))
      if (!headFileNamesMain(this.dir)) {
        await withGitLockRetry(() => this.git(["symbolic-ref", "HEAD", "refs/heads/main"]))
      }
    }

    const install = options.installHooks ?? this.hookInstaller
    await install(this.dir)
    await ensureRepoConfigDefaults(
      this,
      { result: (argv, stdin) => this.gitResult(argv, stdin) },
      options.authorName?.trim() || "OmO Agent",
      fresh && install === migrateRegisteredMemoryHooks,
    )
    const currentHead = await this.head()
    if (currentHead) return currentHead

    const paths: string[] = []
    for (const seed of options.seedFiles ?? []) {
      const relativePath = normalizeSeedPath(seed.relativePath)
      const fullPath = join(this.dir, relativePath)
      await mkdir(dirname(fullPath), { recursive: true })
      await writeFile(fullPath, seed.content, "utf8")
      paths.push(relativePath)
    }

    const author: GitCommitAuthor = {
      agentId: this.agentId,
      authorName: options.authorName?.trim() || "OmO Agent",
    }
    if (paths.length > 0) {
      await this.stage(paths)
      if (await this.hasPathChanges(paths)) {
        return (await this.commitStaged(INITIAL_COMMIT, author)).sha
      }
    }

    await withStrandedGitLockRecovery(this.dir, () =>
      this.git([...NO_AUTO_MAINTENANCE, ...authorFlags(author), "commit", "--allow-empty", "-m", EMPTY_INITIAL_COMMIT]),
    )
    return this.requireHead()
  }

  async ensureOwnerOnly(lock: (operation: () => Promise<void>) => Promise<void>): Promise<void> {
    if (process.platform === "win32" || (await this.configGet("omo.ownerOnly")) === "1") return
    await lock(async () => {
      if ((await this.configGet("omo.ownerOnly")) !== "1") await repairOwnerOnly(this)
    })
  }

  async cleanCheck(): Promise<void> {
    await this.hookInstaller(this.dir)
    await settlePendingRollback(this)
    const porcelain = await this.settledStatus()
    if (!porcelain.trim()) return
    throw new DirtyRepoError(porcelain, describeDirtyMarkdownEncodingIssues(this.dir, porcelain))
  }

  async commitWrite(paths: readonly string[], reason: string, author: GitCommitAuthor): Promise<GitCommitResult> {
    await this.hookInstaller(this.dir)
    const normalized = normalizePathspecs(paths)
    if (normalized.length === 0) throw new NoEffectiveChangesError(normalized)

    await settlePendingRollback(this)
    const porcelain = await this.settledStatus()
    await assertNoUnrelatedChanges(this.dir, normalized, () => Promise.resolve(porcelain))
    await this.stage(normalized)
    this.listings.set(normalized, porcelain)
    return this.commitPrepared(normalized, reason, author)
  }

  // A listing handed over from commitWrite is the one it read under the same write lock just before staging
  // exactly these paths. Staging them cannot add an unrelated entry, so that listing still answers the
  // unrelated-changes check, and it often proves a path change too; each git process saved is tens to
  // hundreds of ms on a loaded host. It is keyed by commitWrite's own array, so no other call can pick it up,
  // and a settled rollback unstages entries, so that case falls back to fresh reads.
  async commitPrepared(paths: readonly string[], reason: string, author: GitCommitAuthor): Promise<GitCommitResult> {
    const listingBeforeStaging = this.listings.get(paths)
    this.listings.delete(paths)
    await this.hookInstaller(this.dir)
    const normalized = normalizePathspecs(paths)
    if (normalized.length === 0) throw new NoEffectiveChangesError(normalized)
    const porcelain = (await settlePendingRollback(this)) ? undefined : listingBeforeStaging
    if (porcelain === undefined) await assertNoUnrelatedChanges(this.dir, normalized, () => this.settledStatus())
    const changed =
      (porcelain !== undefined && porcelainProvesPathChanges(porcelain, normalized)) ||
      (await this.hasPathChanges(normalized))
    if (!changed) throw new NoEffectiveChangesError(normalized)
    await assertNoSecretLikeStaging(normalized, (argv, stdin) => this.gitResult(argv, stdin))
    return this.commitStaged(reason, author)
  }

  async status(paths: readonly string[] = []): Promise<string> {
    const normalized = normalizePathspecs(paths)
    const suffix = normalized.length > 0 ? ["--", ...normalized] : []
    return (await this.git(["-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=all", ...suffix]))
      .stdout
  }

  /** `status()` for a writer holding the memory-write lock: a dead writer's swap leftovers are settled first. */
  async settledStatus(): Promise<string> {
    const porcelain = await this.status()
    return (await settleStrandedWorktreeSwaps(this, porcelain)) ? this.status() : porcelain
  }

  /** Removes a dead writer's index lock, or throws StrandedGitLockError while it may still be in use. */
  async reclaimIndexLock(): Promise<void> {
    const { kept } = await sweepStrandedGitLockFiles(this.dir)
    const indexLock = join(this.dir, ".git", "index.lock")
    const blocking = kept.filter((lock) => lock.path === indexLock)
    if (blocking.length > 0) throw new StrandedGitLockError(blocking)
  }

  /** Projection may opt in to distinguishing a Git failure from a legitimately unborn branch. */
  head(mode?: "verify-unborn"): Promise<string | null> {
    return this.reads.head(mode)
  }
  headCommitTimestamp(): Promise<number | null> {
    return this.reads.headCommitTimestamp()
  }
  verifyRootTree(revision: string): Promise<void> {
    return verifyRootTree(this.dir, revision, (args) => this.git(args, 5_000))
  }
  lsTree(revision = "HEAD", path?: string): Promise<string[]> {
    return this.reads.lsTree(revision, path)
  }
  lsTreeSized(revision = "HEAD"): Promise<readonly GitTreeSizedEntry[]> {
    return this.reads.lsTreeSized(revision)
  }
  lsTreeBlobs(revision = "HEAD"): Promise<readonly GitTreeBlobEntry[]> {
    return this.reads.lsTreeBlobs(revision)
  }
  show(revision: string, path: string): Promise<string> {
    return this.reads.show(revision, path)
  }
  pathCommitTimes(revision: string): Promise<ReadonlyMap<string, number>> {
    return this.commitTimes.at(revision)
  }
  readBlobs(oids: readonly string[]): Promise<ReadonlyMap<string, string>> {
    return this.reads.readBlobs(oids)
  }
  missingObjects(oids: readonly string[]): Promise<ReadonlySet<string>> {
    return this.reads.missingObjects(oids)
  }
  log(options: GitLogOptions = {}): Promise<readonly MemoryCommit[]> {
    return this.reads.log(options)
  }

  /**
   * Roll index and worktree back to HEAD for the given pathspecs after a refused
   * staging: paths tracked at HEAD are restored on both sides (`git restore
   * --source=HEAD --staged --worktree`), and paths new at HEAD are unstaged and
   * removed, so a refused tool call leaves no trace behind.
   */
  async restorePaths(paths: readonly string[]): Promise<void> {
    const normalized = normalizePathspecs(paths)
    if (normalized.length === 0) return
    const atHead = new Set(await this.lsTree("HEAD"))
    const tracked = normalized.filter((path) => atHead.has(path))
    const untracked = normalized.filter((path) => !atHead.has(path))
    if (tracked.length > 0) {
      await withStrandedGitLockRecovery(this.dir, () =>
        this.git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked]),
      )
    }
    for (const path of untracked) {
      await withStrandedGitLockRecovery(this.dir, () =>
        this.git(["rm", "-q", "--cached", "--ignore-unmatch", "--", path]),
      )
      await rm(join(this.dir, path), { force: true })
    }
  }

  /** Undo staged entries only; the working tree is left exactly as it is. */
  async unstage(tracked: readonly string[], untracked: readonly string[]): Promise<void> {
    if (tracked.length > 0) {
      await withStrandedGitLockRecovery(this.dir, () =>
        this.git(["restore", "--source=HEAD", "--staged", "--", ...tracked]),
      )
    }
    if (untracked.length > 0) {
      await withStrandedGitLockRecovery(this.dir, () =>
        this.git(["rm", "-q", "--cached", "-f", "--ignore-unmatch", "--", ...untracked]),
      )
    }
  }

  /** Packs loose objects off the hot path; see `runMemoryRepoMaintenance`. */
  maintain(options: GitMaintenanceOptions): Promise<GitMaintenanceResult> {
    return runMemoryRepoMaintenance((argv, timeoutMs, signal) => this.git(argv, timeoutMs, signal), options)
  }

  async worktreeAdd(path: string, branch: string, startPoint = "HEAD"): Promise<void> {
    await withSerializedGitWorktreeMutation(this.dir, () =>
      withGitLockRetry(() => this.git(["worktree", "add", "-b", branch, path, startPoint])),
    )
  }

  async worktreeRemove(path: string, force = true): Promise<void> {
    await withSerializedGitWorktreeMutation(this.dir, () =>
      withGitLockRetry(() => this.git(["worktree", "remove", ...(force ? ["--force"] : []), path])),
    )
  }

  async merge(ref: string, options: GitMergeOptions = {}): Promise<string> {
    const argv: string[] = [...NO_AUTO_MAINTENANCE, "merge"]
    if (options.noFF ?? true) argv.push("--no-ff")
    if (options.message) argv.push("-m", options.message)
    argv.push(ref)
    await withStrandedGitLockRecovery(this.dir, () => this.git(argv))
    return this.requireHead()
  }

  async configGet(key: string): Promise<string | null> {
    const result = await this.gitResult(["config", "--local", "--get", key])
    if (result.code === 1) return null
    if (result.code !== 0) throw commandError(["config", "--local", "--get", key], result)
    return result.stdout.trim() || null
  }

  async configSet(key: string, value: string): Promise<void> {
    await withSerializedGitConfigMutation(this.dir, async () => {
      await this.git(["config", "--local", key, value])
    })
  }

  private async stage(paths: readonly string[]): Promise<void> {
    await withStrandedGitLockRecovery(this.dir, () => this.git(["add", "-A", "--", ...paths]))
  }

  private async hasPathChanges(paths: readonly string[]): Promise<boolean> {
    return (await this.status(paths)).trim().length > 0
  }

  private async commitStaged(reason: string, author: GitCommitAuthor): Promise<GitCommitResult> {
    // Every index/ref mutation on the commit path runs through transient-lock retry plus stranded
    // lock recovery, so a SIGKILLed writer's debris never wedges or corrupts the repo (omo #10177).
    const landedAfterTimeout = await commitJudgedByOutcome(
      () =>
        withStrandedGitLockRecovery(this.dir, () =>
          this.git([...NO_AUTO_MAINTENANCE, ...authorFlags(author), "commit", "-m", reason], this.commitTimeoutMs),
        ),
      { head: () => this.head(), result: (argv) => this.gitResult(argv) },
      reason,
    )
    return { committed: true, sha: landedAfterTimeout ?? (await this.requireHead()) }
  }

  private async requireHead(): Promise<string> {
    const head = await this.head()
    if (!head) throw new Error("Memory repository has no HEAD commit")
    return head
  }

  private async git(argv: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<GitExecResult> {
    const result = await this.gitResult(argv, undefined, timeoutMs, signal)
    if (result.code !== 0) throw commandError(argv, result)
    return result
  }

  private gitResult(
    argv: readonly string[],
    stdin?: string,
    timeoutMs = GIT_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<GitExecResult> {
    return this.exec.run(argv, {
      cwd: this.dir,
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      ...(stdin === undefined ? {} : { stdin }),
    })
  }
}
