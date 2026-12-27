import { join } from "node:path"
import {
  captureRepoBaseline,
  changedSubmodules,
  findNestedRepos,
  runBaselineRead,
  type RepoBaseline,
  type WorktreeBaseline,
} from "./baseline"
import { nestedPath } from "../merge/shared"
import { exists, runGit } from "./command"
import { writeSyntheticTree } from "./synthetic-tree"

export interface DeltaPatchResult {
  rootPatch: string
  nestedPatches: { relativePath: string; patch: string }[]
  /** Repositories holding work no patch carries, so the isolated tree stays the only copy of it. */
  uncapturedRepos: string[]
}
/** Whether a branch or checkout of `repoDir` holds an object the repository at `sourceDir` does not. */
async function holdsOwnCommits(repoDir: string, sourceDir: string): Promise<boolean> {
  const tips = async (args: string[]) =>
    (await runGit(args, { cwd: repoDir, allowedExitCodes: [0, 1, 128] })).stdout.toString().split("\n").filter(Boolean)
  const found = new Set([
    ...(await tips(["rev-parse", "--verify", "-q", "HEAD"])),
    ...(await tips(["for-each-ref", "--format=%(objectname)"])),
  ])
  if (found.size === 0) return false
  if (!(await exists(join(sourceDir, ".git")))) return true
  for (const oid of found) {
    const has = await runGit(["cat-file", "-e", oid], { cwd: sourceDir, allowedExitCodes: [0, 1, 128] })
    if (has.code !== 0) return true
  }
  return false
}
/**
 * Whether `repoDir` is a repository the source lacks and its status shows anything. That covers one
 * with commits inside it, which discovery does not walk into; one that `repoDir` ignores stays unseen.
 */
async function isNewWithContent(repoDir: string, sourceDir: string): Promise<boolean> {
  if (await exists(join(sourceDir, ".git"))) return false
  const status = await runBaselineRead(["status", "--porcelain", "--untracked-files=all"], { cwd: repoDir }, {})
  return status.stdout.length > 0
}
/** Repositories the child made, added as submodules, or changed inside an existing submodule. */
async function findUncapturedRepos(isolationDir: string, baseline: WorktreeBaseline): Promise<string[]> {
  const head = baseline.root.headCommit
  const gitlinks = async (args: string[]) =>
    (await runGit(args, { cwd: isolationDir })).stdout
      .toString()
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => entry.slice(entry.indexOf("\t") + 1))
  const committed = new Set(head ? await gitlinks(["ls-tree", "-r", "-z", head]) : [])
  const known = new Set(baseline.nested.map((entry) => entry.relativePath))
  const before = new Map((baseline.submodules ?? []).map((entry) => [entry.relativePath, entry.state]))
  const repos = await findNestedRepos(isolationDir)
  // Ignored content is not part of the work, but work found nowhere else would be lost with the copy.
  const onlyHere: string[] = []
  for (const path of repos.ignored) {
    const dir = join(isolationDir, path)
    const source = join(baseline.root.repoRoot, path)
    if ((await holdsOwnCommits(dir, source)) || (await isNewWithContent(dir, source))) onlyHere.push(path)
  }
  const found = [
    ...onlyHere,
    ...repos.included.filter((path) => !known.has(path)),
    ...(await gitlinks(["ls-files", "--stage", "-z"])).filter((path) => !committed.has(path) && !known.has(path)),
    ...(await changedSubmodules(isolationDir, head))
      .filter((entry) => before.get(entry.relativePath) !== entry.state)
      .map((entry) => entry.relativePath),
  ]
  return [...new Set(found)].sort()
}
async function diffTrees(repoRoot: string, base: string, head: string): Promise<string> {
  return (
    await runGit(
      ["diff-tree", "--no-commit-id", "-r", "-p", "--binary", "--no-ext-diff", "--no-textconv", base, head],
      { cwd: repoRoot },
    )
  ).stdout.toString()
}
async function captureRepoDeltaPatch(repoDir: string, baseline: RepoBaseline): Promise<string> {
  const current = await captureRepoBaseline(repoDir)
  let committedPatch = ""
  if (current.headCommit && current.headCommit !== baseline.headCommit) {
    const base = baseline.headCommit || (await writeSyntheticTree(repoDir, "", []))
    committedPatch = await diffTrees(repoDir, base, current.headCommit)
  }
  // Render in the source object database: a copied child's new commits need not exist there.
  const baselineTree = await writeSyntheticTree(baseline.repoRoot, baseline.headCommit, [
    baseline.staged,
    baseline.unstaged,
    baseline.untrackedPatch,
  ])
  const currentTree = await writeSyntheticTree(baseline.repoRoot, baseline.headCommit, [
    committedPatch,
    current.staged,
    current.unstaged,
    current.untrackedPatch,
  ])
  return diffTrees(baseline.repoRoot, baselineTree, currentTree)
}
export async function captureDeltaPatch(isolationDir: string, baseline: WorktreeBaseline): Promise<DeltaPatchResult> {
  const rootPatch = await captureRepoDeltaPatch(isolationDir, baseline.root)
  const nestedPatches: DeltaPatchResult["nestedPatches"] = []
  for (const { relativePath, baseline: nested } of baseline.nested) {
    // The baseline's repository path is a mutation target (synthetic trees write
    // into its object database), so it must still canonically sit under the root.
    await nestedPath(baseline.root.repoRoot, relativePath)
    const dir = join(isolationDir, relativePath)
    if (!(await exists(join(dir, ".git")))) {
      // A baseline-listed repository absent from the isolation means the isolated
      // tree is incomplete; silently treating it as an empty delta would drop work.
      throw new Error(`baseline nested repository missing from isolation: ${relativePath}`)
    }
    const patch = await captureRepoDeltaPatch(dir, nested)
    if (patch.trim()) nestedPatches.push({ relativePath, patch })
  }
  return { rootPatch, nestedPatches, uncapturedRepos: await findUncapturedRepos(isolationDir, baseline) }
}
