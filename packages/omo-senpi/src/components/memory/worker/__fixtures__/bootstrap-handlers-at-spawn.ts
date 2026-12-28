import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import { runChildBootstrap } from "../supervisor-child-bootstrap"

const runDir = process.argv[2]
if (!runDir) throw new Error("run directory is required")

const spawnModel = ((...args: Parameters<typeof spawn>) => {
  const counts = { SIGTERM: process.listenerCount("SIGTERM"), SIGINT: process.listenerCount("SIGINT") }
  writeFileSync(join(runDir, "handlers-at-spawn.json"), JSON.stringify(counts))
  return spawn(...args)
}) as typeof spawn

await runChildBootstrap(runDir, spawnModel)
process.exit(process.exitCode ?? 0)
