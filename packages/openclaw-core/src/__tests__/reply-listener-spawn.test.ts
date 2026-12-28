/// <reference path="../../../../bun-test.d.ts" />

import * as runtime from "@oh-my-opencode/utils/runtime"
import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { spawnReplyListenerDaemon } from "../reply-listener-spawn"

test("#given a project with a bunfig.toml #when the daemon starts from it #then the project does not configure the daemon", async () => {
  const project = mkdtempSync(join(tmpdir(), "openclaw-spawn-project-"))
  const own = mkdtempSync(join(tmpdir(), "openclaw-spawn-own-"))
  const previous = process.cwd()
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n')
  writeFileSync(join(project, "preload.ts"), "Reflect.set(globalThis, 'projectRan', true)\n")
  writeFileSync(
    join(own, "daemon.ts"),
    `import { writeFileSync } from "node:fs"
const seen = { cwd: process.cwd(), projectRan: Reflect.get(globalThis, "projectRan") === true }
writeFileSync(import.meta.dir + "/seen.json", JSON.stringify(seen))
`,
  )
  const spawned = spyOn(runtime, "spawn")
  try {
    process.chdir(project)
    spawnReplyListenerDaemon(join(own, "daemon.ts"), "token")
    await spawned.mock.results[0]?.value.exited

    const seen: { cwd: string; projectRan: boolean } = JSON.parse(readFileSync(join(own, "seen.json"), "utf8"))
    expect(seen.projectRan).toBe(false)
    expect(realpathSync(seen.cwd)).toBe(realpathSync(own))
  } finally {
    process.chdir(previous)
    spawned.mockRestore()
    rmSync(project, { recursive: true, force: true })
    rmSync(own, { recursive: true, force: true })
  }
})
