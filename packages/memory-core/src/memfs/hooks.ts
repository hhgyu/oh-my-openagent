import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { chmod, lstatSync, mkdirSync, readFileSync, rename, rm, writeFile } from "../fs/resilient"
import { resolveHooksDir } from "../git/git-dir"
import { COMMIT_MSG_HOOK_SCRIPT, type MemoryHookChecker, withMemoryHookChecker } from "./hooks-commit-msg"
import { POST_COMMIT_HOOK_SCRIPT, PRE_COMMIT_HOOK_SCRIPT } from "./hooks-scripts"

export type { MemoryHookChecker } from "./hooks-commit-msg"
export { resolveCommonGitDir, resolveHooksDir } from "../git/git-dir"

const HOOK_MODE = 0o700
const HOOK_NAMES = ["pre-commit", "commit-msg", "post-commit"] as const
const OMO_HOOK_HEADERS: ReadonlySet<string> = new Set([
  "# Installed by omo memory-core. Do not edit by hand - regenerated on startup.",
  "# Refuse a hand-written claim receipt header in memory notes. Installed by omo memory-core; regenerated on startup.",
])
const isOmoHook = (script: string): boolean => script.split(/\r?\n/).some((line) => OMO_HOOK_HEADERS.has(line))
const CHECKER_LINE = /^omo_hook_(runtime|script)='((?:[^']|'\\'')*)'\r?$/gm

export interface InstalledHook {
  readonly name: (typeof HOOK_NAMES)[number]
  readonly path: string
  readonly status: "written" | "current" | "foreign"
}

/** Install missing hooks and refresh OmO hooks. Leave hooks from other owners in place. */
export function installHooks(
  repoPath: string,
  options: { readonly checker?: MemoryHookChecker } = {},
): Promise<InstalledHook[]> {
  return syncHooks(repoPath, { installMissing: true, checker: options.checker })
}

/** Refresh only existing OmO hooks, including those shared by linked worktrees. */
export function migrateMemoryHooks(
  repoPath: string,
  options: { readonly checker?: MemoryHookChecker } = {},
): Promise<InstalledHook[]> {
  return syncHooks(repoPath, { installMissing: false, checker: options.checker })
}

async function syncHooks(
  repoPath: string,
  options: { readonly installMissing: boolean; readonly checker?: MemoryHookChecker | undefined },
): Promise<InstalledHook[]> {
  const hooksDir = resolveHooksDir(repoPath)
  if (options.installMissing) mkdirSync(hooksDir, { recursive: true })
  const installed = HOOK_NAMES.map((name) => {
    const path = join(hooksDir, name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    const script = stat?.isFile() ? readFileSync(path, "utf8") : undefined
    return { name, path, stat, script }
  })
  const checker = options.checker ?? installedChecker(installed)
  const scripts = {
    "pre-commit": withMemoryHookChecker(PRE_COMMIT_HOOK_SCRIPT, "pre-commit", checker),
    "commit-msg": withMemoryHookChecker(COMMIT_MSG_HOOK_SCRIPT, "commit-msg", checker),
    "post-commit": POST_COMMIT_HOOK_SCRIPT,
  }

  const results: InstalledHook[] = []
  for (const { name, path, stat, script: current } of installed) {
    if (stat === undefined && !options.installMissing) continue
    if (stat !== undefined && (current === undefined || !isOmoHook(current))) {
      results.push({ name, path, status: "foreign" })
      continue
    }
    const script = scripts[name]
    if (current === script && (process.platform === "win32" || ((stat?.mode ?? 0) & 0o777) === HOOK_MODE)) {
      results.push({ name, path, status: "current" })
      continue
    }
    await replaceAtomically(path, script)
    results.push({ name, path, status: "written" })
  }
  return results
}

function installedChecker(hooks: readonly { readonly script?: string | undefined }[]): MemoryHookChecker | undefined {
  for (const { script } of hooks) {
    if (script === undefined || !isOmoHook(script)) continue
    const values = new Map(
      [...script.matchAll(CHECKER_LINE)].map((match) => [match[1], match[2]?.replaceAll("'\\''", "'")]),
    )
    const execPath = values.get("runtime")
    const checkerScript = values.get("script")
    if (execPath !== undefined && checkerScript !== undefined) return { execPath, script: checkerScript }
  }
  return undefined
}

async function replaceAtomically(path: string, script: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, script, { encoding: "utf8", flag: "wx", mode: HOOK_MODE })
    await chmod(temp, HOOK_MODE)
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}
