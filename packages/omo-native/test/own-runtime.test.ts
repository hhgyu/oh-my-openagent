import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { ensureBunBinShim } from "../bin/lib/bun-bin-shim.js"
import { ownRuntimeArgs } from "../bin/lib/own-runtime.js"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A folder with runtime configuration of its own; a runtime that reads it prints "project". */
function projectFolder(): { readonly project: string; readonly script: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-own-runtime-"))
  roots.push(root)
  const project = join(root, "project")
  mkdirSync(project)
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n')
  writeFileSync(join(project, "preload.ts"), 'console.log("project preload")\n')
  writeFileSync(
    join(project, ".env"),
    "OMO_FROM_PROJECT=project\nOMO_HOME=project\nBUN_OPTIONS=project\nNODE_OPTIONS=project\n",
  )
  const script = join(root, "script.mjs")
  writeFileSync(
    script,
    'const { OMO_FROM_PROJECT, OMO_HOME, BUN_OPTIONS, NODE_OPTIONS } = process.env\nconsole.log("own", [OMO_FROM_PROJECT, OMO_HOME, BUN_OPTIONS, NODE_OPTIONS].join(""))\n',
  )
  return { project, script }
}

const run = (command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env) => {
  const { OMO_FROM_PROJECT: _own, OMO_HOME: _home, BUN_OPTIONS: _bun, NODE_OPTIONS: _node, ...rest } = env
  const result = spawnSync(command, args, { cwd, env: rest, encoding: "utf8", timeout: 20_000, windowsHide: true })
  return result.stdout.trim()
}

describe("omo's own scripts in a folder with runtime configuration", () => {
  test("#given Bun #when a script starts with the options #then nothing of the folder is read", () => {
    const { project, script } = projectFolder()
    expect(run(process.execPath, [script], project)).toBe("project preload\nown projectprojectprojectproject")
    expect(run(process.execPath, [...ownRuntimeArgs(true), script], project)).toBe("own")
  })

  test("#given Node #when asked for the options #then there are none", () => {
    expect(ownRuntimeArgs(false)).toEqual([])
  })

  // The prepared entry only exists on POSIX installs. The second row is what an earlier release left behind.
  for (const [installed, source] of [
    ["the stock entry", "#!/usr/bin/env node\n"],
    [
      "an entry prepared without the options",
      `#!/bin/sh\n':' //; if [ "$OMO_RUNTIME" != node ]; then for b in "\${BUN_INSTALL:-$HOME/.bun}/bin/bun" "$HOME/.bun/bin/bun"; do if [ -x "$b" ]; then exec "$b" "$0" "$@"; fi; done; if command -v bun >/dev/null 2>&1; then exec bun "$0" "$@"; fi; fi; exec node "$0" "$@"\n`,
    ],
  ] as const) {
    test.skipIf(process.platform === "win32")(
      `#given ${installed} in Bun's global tree #when omo prepares it and a shell starts it #then nothing of the folder is read`,
      () => {
        const { project, script } = projectFolder()
        const home = realpathSync(mkdtempSync(join(tmpdir(), "omo-own-runtime-home-")))
        roots.push(home)
        const bin = join(home, ".bun", "install", "global", "node_modules", "omo-ai", "bin")
        mkdirSync(bin, { recursive: true })
        mkdirSync(join(home, ".bun", "bin"))
        symlinkSync(process.execPath, join(home, ".bun", "bin", "bun"))
        const entry = join(bin, "omo.js")
        writeFileSync(entry, source + readFileSync(script, "utf8"))
        const env = { ...process.env, HOME: home, BUN_INSTALL: join(home, ".bun"), OMO_RUNTIME: "bun" }

        ensureBunBinShim({ scriptPath: entry, env, homedir: () => home })

        expect(run("/bin/sh", [entry], project, env)).toBe("own")
      },
    )
  }
})
