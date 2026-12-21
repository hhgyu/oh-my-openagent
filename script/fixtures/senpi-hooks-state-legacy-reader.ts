import { mock } from "bun:test"
import * as actualFs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

// The legacy writer's remaining work (full snapshot, lock removal) runs inside the
// reader's first refused lock attempt, so the truncate/write boundary is crossed at
// the same instruction on every run instead of racing a second process's clock.
const root = actualFs.mkdtempSync(join(tmpdir(), "omo-hooks-legacy-"))
const cwd = join(root, "project")
const agentDir = join(root, "agent")
const { CONFIG_DIR_NAME } = await import("@code-yeongyu/senpi/config")
const statePath = join(cwd, CONFIG_DIR_NAME, "hooks-state.json")
const lockPath = `${statePath}.lock`
const trustedEntry = {
  enabled: true,
  trustedHash: "sha256:trusted",
  scope: "project",
  sourcePath: "/project/hooks.json",
  commandPreview: "echo trusted",
  updatedAt: "2026-08-31T00:00:00.000Z",
}
const snapshot = `${JSON.stringify({ version: 1, hooks: { hk_trusted: trustedEntry } })}\n`

actualFs.mkdirSync(dirname(statePath), { recursive: true })
actualFs.mkdirSync(lockPath)
actualFs.writeFileSync(statePath, "", "utf8")

let released = false
let truncatedReads = 0
let lockAttempts = 0

function completeLegacyWrite(): void {
  actualFs.writeFileSync(statePath, snapshot, "utf8")
  actualFs.rmSync(lockPath, { recursive: true, force: true })
  released = true
}

// Captured before mock.module rewires the live bindings, or the wrappers would call themselves.
const realReadFileSync = actualFs.readFileSync
const realMkdirSync = actualFs.mkdirSync
const realStatSync = actualFs.statSync
const lockFs = {
  mkdirSync: (...args: Parameters<typeof actualFs.mkdirSync>) => {
    if (args[0] === lockPath) lockAttempts += 1
    return realMkdirSync(...args)
  },
  statSync: (...args: Parameters<typeof actualFs.statSync>) => {
    const stat = realStatSync(...args)
    // The bundled lock implementation has observed the competing writer's lock.
    if (args[0] === lockPath && lockAttempts === 1 && !released) completeLegacyWrite()
    return stat
  },
}
mock.module("node:fs", () => ({
  ...actualFs,
  ...lockFs,
  default: { ...actualFs.default, ...lockFs },
  readFileSync: (...args: Parameters<typeof actualFs.readFileSync>) => {
    const value = realReadFileSync(...args)
    if (args[0] === statePath && value === "") truncatedReads += 1
    return value
  },
}))

const { FileHookStateStorage } = await import("@code-yeongyu/senpi/hook-state")
try {
  const state = new FileHookStateStorage({ cwd, agentDir }).read("project")
  process.stdout.write(`${JSON.stringify({ released, truncatedReads, lockAttempts, state })}\n`)
} finally {
  actualFs.rmSync(root, { recursive: true, force: true })
}
