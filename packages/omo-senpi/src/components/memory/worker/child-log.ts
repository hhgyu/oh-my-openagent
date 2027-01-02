import { homedir } from "node:os"
import { basename, join } from "node:path"

import { stat } from "@oh-my-opencode/memory-core/fs"

/** The supervisor's own error output, the only log of a run that failed before its child had one. */
export const SUPERVISOR_STDERR_FILENAME = "supervisor-stderr.log"

/** Where the newest failing reflection run left its error output, as remediation copy names it. */
export interface ReflectionChildLog {
  /** Absolute `child-stderr.log` path of that run, or `supervisor-stderr.log` when no child wrote one. */
  readonly path: string
  /** False once the run directory has been pruned, so the path no longer resolves. */
  readonly present: boolean
}

/**
 * Locates `<reflectionDir>/runs/<runId>/child-stderr.log` (the run directory `runner-execution`
 * supervises). Returns undefined when the failure carries no usable run id, so the caller falls
 * back to the generic hint instead of naming a guessed path. A run with no child output but some
 * supervisor output is named by the latter.
 */
export async function locateReflectionChildLog(
  reflectionDir: string,
  runId: string | undefined,
): Promise<ReflectionChildLog | undefined> {
  const id = runId?.trim() ?? ""
  if (id === "" || id === "." || id === ".." || basename(id) !== id) return undefined
  const path = join(reflectionDir, "runs", id, "child-stderr.log")
  const child = await fileSize(path)
  if (child === undefined || child === 0) {
    const supervisorPath = join(reflectionDir, "runs", id, SUPERVISOR_STDERR_FILENAME)
    if (((await fileSize(supervisorPath)) ?? 0) > 0) return { path: supervisorPath, present: true }
  }
  return { path, present: child !== undefined }
}

async function fileSize(path: string): Promise<number | undefined> {
  return stat(path).then(
    (info) => (info.isFile() ? info.size : undefined),
    () => undefined,
  )
}

export function homeRelativePath(path: string, home: string = homedir()): string {
  return home !== "" && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}
