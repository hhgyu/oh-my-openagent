import { join } from "node:path"
import { existsSync, readdir } from "../fs/resilient"

const TERMINAL_SENTINELS = ["final.json", "abandoned.json", "quarantined.json"]

export async function hasUnfinishedRun(reflectionDir: string, exceptRunId?: string): Promise<boolean> {
  const runsDir = join(reflectionDir, "runs")
  const names = await readdir(runsDir).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  })
  return names.some(
    (name) =>
      name !== exceptRunId &&
      !name.startsWith(".") &&
      !TERMINAL_SENTINELS.some((file) => existsSync(join(runsDir, name, file))),
  )
}
