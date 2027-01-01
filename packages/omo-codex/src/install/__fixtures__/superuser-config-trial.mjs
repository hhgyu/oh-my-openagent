// Run by codex-config-superuser.test.ts as the superuser: `<runtime> superuser-config-trial.mjs installer|hook`.
// Prints what became of each case. The person is an id without an account, and everything lies in one temporary folder.
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const PERSON = 54_321
const BEFORE = 'model = "gpt-5"\n'
const hook = process.argv[2] === "hook"
const change = await (hook ? hookChange() : installerChange())

const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "omo-superuser-"))
fs.chmodSync(root, 0o755)
const results = {}
let number = 0

async function hookChange() {
  const { ensureOwnerOnly, readConfig, writeConfig } =
    await import("../../../plugin/scripts/migrate-codex-config/write-config.mjs")
  return (configPath, ofProject) => {
    writeConfig(configPath, `${readConfig(configPath)}changed = true\n`)
    if (!ofProject) ensureOwnerOnly(configPath)
  }
}

// Node cannot load the installer's TypeScript, so each runtime loads its own copy only.
async function installerChange() {
  const { readCodexConfig, writeCodexConfig, writeProjectCodexConfig } = await import("../codex-config-atomic-write.ts")
  return (configPath, ofProject) => {
    const content = readCodexConfig(configPath, { create: true }) ?? ""
    const next = `${content}changed = true\n`
    if (ofProject) writeProjectCodexConfig(configPath, next, { path: `${configPath}.before`, content })
    else writeCodexConfig(configPath, next)
  }
}

/** What a whole first installation leaves of a person who had no Codex home. */
async function firstInstallation() {
  const { runCodexInstaller } = await import("../install-codex.ts")
  const { createRepoWithBuiltComponentBins } = await import("../install-codex-test-fixtures.ts")
  const home = join(root, "newcomer")
  const codexHome = join(home, ".codex")
  const repoRoot = await createRepoWithBuiltComponentBins()
  fs.mkdirSync(home)
  own(home)
  // sudo drops what the test setup put in the environment.
  process.env.OMO_CODEX_DISABLE_POSTHOG = "1"
  try {
    await runCodexInstaller({
      codexHome,
      binDir: join(home, "bin"),
      projectDirectory: home,
      homeDirectory: home,
      repoRoot,
      env: { HOME: home },
      astGrepInstaller: async () => ({ kind: "skipped", reason: "test" }),
      runCommand: async () => undefined,
    })
    return { folder: state(codexHome), config: state(join(codexHome, "config.toml")) }
  } catch (error) {
    return { answer: error.message }
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true })
  }
}

const own = (path) => fs.lchownSync(path, PERSON, PERSON)
const state = (path) => {
  const stats = fs.statSync(path)
  const owner = { 0: "superuser", [PERSON]: "person" }[stats.uid] ?? String(stats.uid)
  return `${owner} ${(stats.mode & 0o777).toString(8)}`
}
function file(path, owner, mode) {
  fs.writeFileSync(path, BEFORE)
  fs.chmodSync(path, mode)
  if (owner === PERSON) own(path)
}

function check(name, prepare, ofProject = false) {
  const home = join(root, `person${(number += 1)}`)
  const codex = join(home, ".codex")
  const secret = join(root, `superuser${number}`)
  fs.mkdirSync(home)
  fs.mkdirSync(secret)
  own(home)
  const config = join(codex, "config.toml")
  const target = prepare({ codex, config, secret }) ?? config
  let answer = "ok"
  try {
    change(config, ofProject)
  } catch (error) {
    answer = error.message
  }
  const result = { config: state(target), answer }
  if (fs.lstatSync(config).isSymbolicLink() && answer === "ok") result.link = true
  if (answer !== "ok") result.unchanged = fs.readFileSync(target, "utf8") === BEFORE
  const backup = join(codex, "config.toml.backup-2026-12-01T10-11-12-345Z")
  if (fs.existsSync(backup)) result.backup = state(backup)
  results[name] = result
}
const ownFolder = (codex) => {
  fs.mkdirSync(codex)
  own(codex)
}

try {
  check("new config", ({ codex }) => ownFolder(codex))
  check("own config", ({ codex, config }) => {
    ownFolder(codex)
    file(config, PERSON, 0o600)
  })
  for (const [name, linkOwner] of [
    ["own link to an own file", PERSON],
    ["the superuser's link to an own file", 0],
  ])
    check(name, ({ codex, config }) => {
      ownFolder(codex)
      const dotfile = join(codex, "dotfiles.toml")
      file(dotfile, PERSON, 0o600)
      fs.symlinkSync(dotfile, config)
      if (linkOwner === PERSON) own(config)
      return dotfile
    })
  check("own link to the superuser's file", ({ codex, config, secret }) => {
    ownFolder(codex)
    const target = join(secret, "file")
    file(target, 0, 0o600)
    fs.symlinkSync(target, config)
    own(config)
    return target
  })
  check("own folder link to the superuser's folder", ({ codex, secret }) => {
    file(join(secret, "config.toml"), 0, 0o644)
    fs.symlinkSync(secret, codex)
    own(codex)
  })
  check("config only the superuser can read", ({ codex, config }) => {
    ownFolder(codex)
    file(config, 0, 0o600)
  })
  check("what an earlier run left", ({ codex, config }) => {
    ownFolder(codex)
    file(config, 0, 0o644)
    file(join(codex, "config.toml.backup-2026-12-01T10-11-12-345Z"), 0, 0o644)
  })
  check("own config in a folder of the superuser", ({ codex, config }) => {
    ownFolder(codex)
    file(config, PERSON, 0o600)
    fs.lchownSync(dirname(codex), 0, 0)
  })
  check("what an earlier run left in a folder of the superuser", ({ codex, config }) => {
    ownFolder(codex)
    file(config, 0, 0o644)
    file(join(codex, "config.toml.backup-2026-12-01T10-11-12-345Z"), 0, 0o644)
    fs.lchownSync(dirname(codex), 0, 0)
  })
  check("own link to the superuser's file in a folder of the superuser", ({ codex, config, secret }) => {
    ownFolder(codex)
    const target = join(secret, "file")
    file(target, 0, 0o600)
    fs.symlinkSync(target, config)
    own(config)
    fs.lchownSync(dirname(codex), 0, 0)
    return target
  })
  check(
    "a project's own config",
    ({ codex, config }) => {
      ownFolder(codex)
      file(config, PERSON, 0o664)
    },
    true,
  )
  check(
    "a project's link to the superuser's file",
    ({ codex, config, secret }) => {
      ownFolder(codex)
      const target = join(secret, "file")
      file(target, 0, 0o644)
      fs.symlinkSync(target, config)
      own(config)
      return target
    },
    true,
  )
  if (!hook) results["first installation"] = await firstInstallation()
  results.rights = process.geteuid() === 0 && process.getegid() === 0 ? "superuser" : "changed"
  console.log(JSON.stringify(results))
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
