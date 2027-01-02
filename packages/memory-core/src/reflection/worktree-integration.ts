import { existsSync } from "../fs/resilient"
import { rm } from "../fs/resilient"
import { resolve } from "node:path"
import type { GitExec, GitExecResult } from "../git"
import { NO_AUTO_MAINTENANCE } from "../git/no-auto-maintenance"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import type { ReflectionCleanupReceipt, ReflectionWorktree } from "./worktree"

const GIT_TIMEOUT_MS = 30_000

export interface ValidatedReflectionTip {
  readonly tipSha: string
  readonly changedPaths: readonly string[]
}

export type ReflectionIntegrationMode = "auto" | "integration"

export type ReflectionIntegrationProbe =
  | {
      readonly status: "integrated"
      readonly evidence: "receipt" | "ancestry"
      readonly integrationSha: string
    }
  | { readonly status: "not_integrated" }

export type LegacyAutoRunReceiptProbe =
  | { readonly status: "integrated"; readonly evidence: "receipt"; readonly integrationSha: string }
  | { readonly status: "not_integrated" }

export interface ReflectionIntegrationResult {
  readonly outcome: "merged" | "parent_dirty" | "merge_conflict" | "failed"
  readonly integrationSha?: string
  readonly detail?: string
}

export type WriterLock = <T>(operation: () => Promise<T>) => Promise<T>

export interface ProbeReflectionIntegrationInput {
  readonly mode: ReflectionIntegrationMode
  readonly runId: string
  readonly validatedTipSha: string
}

export interface IntegrateValidatedReflectionInput {
  readonly mode: ReflectionIntegrationMode
  readonly runId: string
  readonly summary: string
  readonly validated: ValidatedReflectionTip
  readonly withWriterLock: WriterLock
}

/** Legacy-only recovery for auto runs that predate durable validated-tip checkpoints. */
export async function probeLegacyAutoRunReceipt(
  worktree: ReflectionWorktree,
  runId: string,
): Promise<LegacyAutoRunReceiptProbe> {
  const integrationSha = await findExactRunReceipt(worktree, runId)
  return integrationSha === null
    ? { status: "not_integrated" }
    : { status: "integrated", evidence: "receipt", integrationSha }
}

export async function probeReflectionIntegration(
  worktree: ReflectionWorktree,
  input: ProbeReflectionIntegrationInput,
): Promise<ReflectionIntegrationProbe> {
  if (input.mode === "auto") {
    const receipt = await findExactRunReceipt(worktree, input.runId, input.validatedTipSha)
    if (receipt !== null) {
      return { status: "integrated", evidence: "receipt", integrationSha: receipt }
    }
  }

  if (await isAncestor(worktree.exec, worktree.parent.dir, input.validatedTipSha, "HEAD")) {
    const head = await git(worktree.exec, worktree.parent.dir, ["rev-parse", "--verify", "HEAD"])
    return { status: "integrated", evidence: "ancestry", integrationSha: head.stdout.trim() }
  }
  return { status: "not_integrated" }
}

/**
 * Merges the validated tip into the parent. `stopped` is asked directly before `git merge` is spawned: a run can be
 * switched off while the reads before it, or git's own wait to start, are awaited. Anything but `false` from it is
 * returned and nothing merges.
 */
export async function integrateValidatedReflection<Stop = never>(
  worktree: ReflectionWorktree,
  input: IntegrateValidatedReflectionInput & { readonly stopped?: () => Stop | false },
): Promise<ReflectionIntegrationResult | Stop> {
  return input.withWriterLock(async () => {
    const existing = await probeReflectionIntegration(worktree, {
      mode: input.mode,
      runId: input.runId,
      validatedTipSha: input.validated.tipSha,
    })
    if (existing.status === "integrated") {
      return { outcome: "merged", integrationSha: existing.integrationSha }
    }
    if (input.mode === "integration") {
      return { outcome: "failed", detail: "Reflection branch tip is not reachable from parent HEAD" }
    }

    const mergeHead = await optionalRevision(worktree.exec, worktree.parent.dir, "MERGE_HEAD")
    if (mergeHead === input.validated.tipSha) {
      const aborted = await run(worktree.exec, worktree.parent.dir, ["merge", "--abort"])
      if (aborted.code !== 0) {
        return { outcome: "failed", detail: aborted.stderr.trim() || "Owned reflection merge could not be aborted" }
      }
    } else if (mergeHead !== null) {
      return { outcome: "parent_dirty", detail: "Parent repository contains another interrupted merge" }
    }

    if ((await worktree.parent.settledStatus()).trim()) {
      return { outcome: "parent_dirty" }
    }

    const switched: { off?: { readonly value: Stop } } = {}
    const mergeArgv = [
      ...NO_AUTO_MAINTENANCE,
      "merge",
      "--no-ff",
      input.validated.tipSha,
      "-m",
      `merge(reflection): ${input.summary}`,
      "-m",
      `Omo-Run: ${input.runId}`,
    ]
    const attempt = await run(worktree.exec, worktree.parent.dir, mergeArgv, () => {
      const value = input.stopped === undefined ? false : input.stopped()
      if (value === false) return
      switched.off = { value }
      throw new Error("reflection merge switched off")
    }).then(
      (result) => ({ result }),
      (error: unknown) => {
        if (switched.off === undefined) throw error
        return switched.off
      },
    )
    if ("value" in attempt) return attempt.value
    const merge = attempt.result
    if (merge.code === 0) {
      const head = await git(worktree.exec, worktree.parent.dir, ["rev-parse", "--verify", "HEAD"])
      return { outcome: "merged", integrationSha: head.stdout.trim() }
    }

    const landedMergeHead = await optionalRevision(worktree.exec, worktree.parent.dir, "MERGE_HEAD")
    const unmerged = await run(worktree.exec, worktree.parent.dir, ["diff", "--name-only", "--diff-filter=U"])
    if (landedMergeHead === input.validated.tipSha) {
      const aborted = await run(worktree.exec, worktree.parent.dir, ["merge", "--abort"])
      if (aborted.code !== 0) {
        return { outcome: "failed", detail: aborted.stderr.trim() || "Reflection merge conflict could not be aborted" }
      }
    }
    if (landedMergeHead === input.validated.tipSha || unmerged.stdout.trim()) {
      return { outcome: "merge_conflict", detail: merge.stderr.trim() }
    }
    return { outcome: "failed", detail: merge.stderr.trim() || "Reflection merge failed" }
  })
}

export async function cleanupReflectionWorktree(worktree: ReflectionWorktree): Promise<ReflectionCleanupReceipt> {
  await worktree.parent.worktreeRemove(worktree.dir, true).catch(() => undefined)
  await rm(worktree.dir, { recursive: true, force: true }).catch(() => undefined)
  await run(worktree.exec, worktree.parent.dir, ["worktree", "prune"])
  await run(worktree.exec, worktree.parent.dir, ["branch", "-D", worktree.branch])
  const listed = await run(worktree.exec, worktree.parent.dir, ["worktree", "list", "--porcelain"])
  const branchRef = await run(worktree.exec, worktree.parent.dir, [
    "show-ref",
    "--verify",
    `refs/heads/${worktree.branch}`,
  ])
  return {
    worktreeRemoved:
      !existsSync(worktree.dir) && !listed.stdout.split(/\r?\n/).includes(`worktree ${resolve(worktree.dir)}`),
    branchRemoved: branchRef.code !== 0,
  }
}

async function findExactRunReceipt(
  worktree: ReflectionWorktree,
  runId: string,
  validatedTipSha?: string,
): Promise<string | null> {
  const commits = await run(worktree.exec, worktree.parent.dir, ["rev-list", `${worktree.baseSha}..HEAD`, "--"])
  if (commits.code !== 0) return null
  for (const commit of commits.stdout.split(/\r?\n/).filter(Boolean)) {
    if (!(await hasExactRunReceipt(worktree.exec, worktree.parent.dir, commit, runId))) continue
    if (
      validatedTipSha === undefined ||
      (await isAncestor(worktree.exec, worktree.parent.dir, validatedTipSha, commit))
    )
      return commit
  }
  return null
}

async function hasExactRunReceipt(exec: GitExec, cwd: string, commit: string, runId: string): Promise<boolean> {
  const trailers = await run(exec, cwd, [
    ...STABLE_LOG_OUTPUT,
    "show",
    "-s",
    "--format=%(trailers:key=Omo-Run,valueonly)",
    commit,
  ])
  return trailers.code === 0 && trailers.stdout.split(/\r?\n/).some((value) => value === runId)
}

async function isAncestor(exec: GitExec, cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  return (await run(exec, cwd, ["merge-base", "--is-ancestor", ancestor, descendant])).code === 0
}

async function optionalRevision(exec: GitExec, cwd: string, revision: string): Promise<string | null> {
  const result = await run(exec, cwd, ["rev-parse", "-q", "--verify", revision])
  return result.code === 0 ? result.stdout.trim() || null : null
}

async function git(exec: GitExec, cwd: string, argv: readonly string[]): Promise<GitExecResult> {
  const result = await run(exec, cwd, argv)
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${argv.join(" ")} failed`)
  return result
}

function run(exec: GitExec, cwd: string, argv: readonly string[], beforeSpawn?: () => void): Promise<GitExecResult> {
  return exec.run(argv, {
    cwd,
    beforeSpawn,
    timeoutMs: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  })
}
