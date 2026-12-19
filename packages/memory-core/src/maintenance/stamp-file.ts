import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"

import { open, readFile, rename, unlink } from "../fs/resilient"

interface MaintenanceStamps {
  readonly attemptedAt?: number
  readonly retentionAt?: number
}

export async function readMaintenanceStamps(runtime: string): Promise<MaintenanceStamps> {
  let value: unknown
  try {
    value = JSON.parse(await readFile(join(runtime, "maintenance.json"), "utf8"))
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT"))
      return {}
    throw error
  }
  if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1) return {}
  return {
    ...("attemptedAt" in value && typeof value.attemptedAt === "number" && Number.isFinite(value.attemptedAt)
      ? { attemptedAt: value.attemptedAt }
      : {}),
    ...("retentionAt" in value && typeof value.retentionAt === "number" && Number.isFinite(value.retentionAt)
      ? { retentionAt: value.retentionAt }
      : {}),
  }
}

// Both updates run under the identity maintenance lock. Git config is shared with active dream worktrees.
export async function writeMaintenanceStamp(runtime: string, key: keyof MaintenanceStamps, at: number): Promise<void> {
  const path = join(runtime, "maintenance.json")
  const value = { version: 1, ...(await readMaintenanceStamps(runtime)), [key]: at }
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  const file = await open(temporary, "wx", 0o600)
  let renamed = false
  try {
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8")
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
    renamed = true
    await syncDirectory(dirname(path))
  } finally {
    if (!renamed) await unlink(temporary).catch(() => undefined)
  }
}

async function syncDirectory(path: string): Promise<void> {
  try {
    const directory = await open(path, "r")
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined
    if (process.platform !== "win32" || !["EISDIR", "EPERM"].includes(String(code))) throw error
  }
}
