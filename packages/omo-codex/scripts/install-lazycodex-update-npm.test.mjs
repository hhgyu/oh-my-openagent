import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { delimiter, join } from "node:path"
import test, { afterEach } from "node:test"
import { fileURLToPath } from "node:url"

import { makeTempDir } from "./install-test-fixtures.mjs"

const homes = []

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

// Node runs the shipped installer, as it does for a user: Bun would find a `.cmd` file by itself and hide #17977.
const installer = fileURLToPath(new URL("./install-local.mjs", import.meta.url))
const windows = process.platform === "win32"

/** Runs `update` with an npm and npx of this test, installed the way npm installs its own: `.cmd` files on Windows. */
async function update(npm) {
  const home = await makeTempDir()
  homes.push(home)
  const dir = join(home, "npm-bin")
  mkdirSync(dir, { recursive: true })
  const ran = join(dir, "npx-ran.txt")
  const npx = windows ? `echo %*> "${ran}"` : `echo "$@" > '${ran}'`
  for (const [name, body] of Object.entries({ npm, npx })) {
    const file = join(dir, windows ? `${name}.cmd` : name)
    writeFileSync(file, windows ? `@echo off\r\n${body}\r\n` : `#!/bin/sh\n${body}\n`)
    chmodSync(file, 0o755)
  }
  const result = spawnSync(process.execPath, [installer, "update"], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: join(home, ".codex"),
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      PATH: [dir, process.env.PATH].join(delimiter),
      LAZYCODEX_CURRENT_VERSION: "5.1.106",
      LAZYCODEX_LATEST_VERSION: "",
    },
  })
  return { ...result, installed: existsSync(ran) ? readFileSync(ran, "utf8").trim() : undefined }
}

test("#given a newer release on npm #when updating #then the version is looked up and the installer runs (#17977)", async () => {
  const { status, installed, stdout, stderr } = await update("echo 5.1.193")

  assert.equal(status, 0, stdout + stderr)
  assert.equal(installed, "--yes lazycodex-ai@latest install --no-tui --codex-autonomous")
})

test("#given an npm that fails #when updating #then the reason is named and nothing is installed", async () => {
  const { status, installed, stdout } = await update(windows ? "exit /b 7" : "exit 7")

  assert.equal(status, 1)
  assert.match(stdout, /exit code 7/)
  assert.equal(installed, undefined)
})

test("#given a custom update command #when input is piped to the update #then the command receives it", async () => {
  const home = await makeTempDir()
  homes.push(home)
  const received = join(home, "received.txt")
  const script = `process.stdin.pipe(require("node:fs").createWriteStream(${JSON.stringify(received)}))`

  const result = spawnSync(process.execPath, [installer, "update"], {
    encoding: "utf8",
    input: "sample-input",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: join(home, ".codex"),
      LAZYCODEX_CURRENT_VERSION: "5.1.106",
      LAZYCODEX_LATEST_VERSION: "5.1.193",
      LAZYCODEX_AUTO_UPDATE_COMMAND: process.execPath,
      LAZYCODEX_AUTO_UPDATE_ARGS_JSON: JSON.stringify(["-e", script]),
    },
  })

  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(readFileSync(received, "utf8"), "sample-input")
})

const windowsOnly = { skip: windows ? false : "only Windows has .exe and .cmd forms and searches the current folder" }

/** An update that sees only `dir` and the system folder on PATH, started in `cwd`. */
function updateWith(home, dir, cwd, extra) {
  return spawnSync(process.execPath, [installer, "update"], {
    cwd,
    encoding: "utf8",
    env: {
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      PATHEXT: process.env.PATHEXT,
      TEMP: home,
      TMP: home,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: join(home, ".codex"),
      PATH: [dir, join(process.env.SystemRoot ?? "", "System32")].join(delimiter),
      LAZYCODEX_CURRENT_VERSION: "5.1.106",
      ...extra,
    },
  })
}

test(
  "#given native npm and npx on Windows #when updating #then they get their arguments unchanged",
  windowsOnly,
  async () => {
    const home = await makeTempDir()
    homes.push(home)
    const dir = join(home, "native bin")
    mkdirSync(dir)
    const received = join(home, "received.txt")
    // A copy of Node stands in for the native programs; the preloaded script makes it act as them.
    for (const name of ["npm", "npx"]) copyFileSync(process.execPath, join(dir, `${name}.exe`))
    const preload = join(home, "act.cjs")
    writeFileSync(
      preload,
      `const path = require("node:path")
const name = path.basename(process.execPath)
if (name === "npm.exe") { console.log("5.1.193"); process.exit(0) }
if (name === "npx.exe") { require("node:fs").writeFileSync(${JSON.stringify(received)}, path.basename(process.argv[1])); process.exit(0) }
`,
    )

    const result = updateWith(home, dir, home, {
      NODE_OPTIONS: `--require "${preload.replaceAll("\\", "/")}"`,
      LAZYCODEX_AUTO_UPDATE_COMMAND: "npx",
      LAZYCODEX_AUTO_UPDATE_ARGS_JSON: JSON.stringify(["%OMO_LITERAL%"]),
      OMO_LITERAL: "expanded",
    })

    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(readFileSync(received, "utf8"), "%OMO_LITERAL%")
  },
)

test(
  "#given a project with its own npm and npx files #when updating there #then only those on PATH run",
  windowsOnly,
  async () => {
    const home = await makeTempDir()
    homes.push(home)
    const dir = join(home, "installed bin")
    const project = join(home, "project")
    const log = join(home, "log.txt")
    for (const [folder, label] of [
      [dir, "installed"],
      [project, "project"],
    ]) {
      mkdirSync(folder)
      writeFileSync(join(folder, "npm.cmd"), `@echo off\r\n>>"${log}" echo ${label} npm\r\necho 5.1.193\r\n`)
      writeFileSync(join(folder, "npx.cmd"), `@echo off\r\n>>"${log}" echo ${label} npx %*\r\n`)
    }

    const result = updateWith(home, dir, project, {})

    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.deepEqual(readFileSync(log, "utf8").trim().split(/\r?\n/), [
      "installed npm",
      "installed npx --yes lazycodex-ai@latest install --no-tui --codex-autonomous",
    ])
  },
)
