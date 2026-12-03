#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { closeSync, existsSync, openSync, readFileSync, statSync } from "node:fs"
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"

// The published payload is the only artifact a user installs, and `npm pack --dry-run` cannot prove
// it installs: oh-my-openagent@5.0.0-beta.43 shipped without the prompts-core directive and
// lazycodex-ai@5.0.0-beta.43 without shared-skills/skill-source-filter.mjs, and both died at
// `npm run sync:skills` on first install while every gate stayed green.
const REQUIRED_INSTALLED_ARTIFACTS = [
  join(".codex-plugin", "plugin.json"),
  join("skills", "ultrawork", "SKILL.md"),
  join("package.json"),
]

export function findMissingInstalledArtifacts(pluginPath) {
  return REQUIRED_INSTALLED_ARTIFACTS.filter((relativePath) => !existsSync(join(pluginPath, relativePath)))
}

export function parseSmokeArgs(argv) {
  const args = { packageSpec: null, tarballPath: null, keep: false }
  for (const argument of argv) {
    if (argument === "--keep") args.keep = true
    else if (argument.startsWith("--package=")) args.packageSpec = argument.slice("--package=".length)
    else if (argument.startsWith("--tarball=")) args.tarballPath = argument.slice("--tarball=".length)
  }
  return args
}

// Windows cannot spawn npm.cmd without a shell, and a shell turns the spec into a command line, so
// the spec is constrained to a package specifier before it is ever passed down.
const PACKAGE_SPEC_PATTERN = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:@[\w.-]+)?$/i

export function isSupportedPackageSpec(packageSpec) {
  return PACKAGE_SPEC_PATTERN.test(packageSpec)
}

const REGISTRY = "https://registry.npmjs.org"
const PROBE_TIMEOUT_MS = 15_000

/** The registry URL of one version's tarball; a scoped package keeps its scope only in the path prefix. */
export function registryTarballUrl(name, version) {
  const bareName = name.startsWith("@") ? name.slice(name.indexOf("/") + 1) : name
  return `${REGISTRY}/${name}/-/${bareName}-${version}.tgz`
}

function resolveDistTagVersion(name, tag) {
  return execFileSync("npm", ["view", `${name}@${tag}`, "version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    shell: process.platform === "win32",
  }).trim()
}

// npm moves the `latest` dist-tag before the new version's tarball is committed: right after 5.1.78
// published, `latest` pointed at it while its tarball answered 404 for about three minutes (#14257), so
// `npm pack <pkg>@latest` failed on a half-published window. The spec is resolved to latest's version,
// that exact tarball is waited for (bounded), and the exact version is packed, so the artifact checked
// is the artifact installed even if `latest` moves again in between.
export async function resolveCommittedLatestSpec(
  packageSpec,
  {
    deadlineMs,
    delayMs,
    viewVersion = resolveDistTagVersion,
    fetchImpl = fetch,
    now = Date.now,
    sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
    log = console.log,
  },
) {
  const at = packageSpec.lastIndexOf("@")
  if (at <= 0 || packageSpec.slice(at + 1) !== "latest") return packageSpec
  const name = packageSpec.slice(0, at)
  const version = viewVersion(name, "latest")
  if (!isSupportedPackageSpec(`${name}@${version}`)) {
    throw new Error(`npm view ${packageSpec} version returned an unrecognized version: ${JSON.stringify(version)}`)
  }
  const url = registryTarballUrl(name, version)
  const start = now()
  for (;;) {
    let reason
    try {
      const response = await fetchImpl(url, {
        method: "HEAD",
        headers: { "Cache-Control": "no-cache" },
        cache: "no-store",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      if (response.status === 200) {
        log(`${name}@latest is ${version}; tarball committed after ${Math.round((now() - start) / 1000)} s`)
        return `${name}@${version}`
      }
      reason = String(response.status)
    } catch (error) {
      reason = `probe failed (${error instanceof Error ? error.message : String(error)})`
    }
    const elapsed = now() - start
    const remaining = deadlineMs - elapsed
    if (remaining <= 0) {
      const waited = elapsed < 60_000 ? `${Math.round(elapsed / 1000)} s` : `${Math.floor(elapsed / 60_000)} min`
      throw new Error(`registry not committed: ${name}@${version} tarball ${reason} for ${waited}`)
    }
    log(`${name}@latest is ${version}; tarball ${reason}, ${Math.round(remaining / 1000)} s left`)
    await sleep(Math.min(delayMs, remaining))
  }
}

// A non-numeric override would make the deadline NaN, which `remaining <= 0` never reaches, so the
// smoke would poll forever; a bad value fails by name instead of falling back silently.
export function registryWaitFromEnv(env) {
  const seconds = (key, fallback) => {
    const raw = env[key]
    if (raw === undefined) return fallback
    const value = raw.trim() === "" ? Number.NaN : Number(raw)
    if (!Number.isFinite(value) || value <= 0) throw new Error(`invalid ${key}: ${raw}`)
    return value
  }
  return {
    deadlineMs: seconds("PUBLISHED_SMOKE_REGISTRY_WAIT_SECONDS", 1200) * 1000,
    delayMs: seconds("PUBLISHED_SMOKE_REGISTRY_POLL_SECONDS", 15) * 1000,
  }
}

const THIN_WRAPPER_NAME = "oh-my-openagent"

// oh-my-openagent is a thin wrapper that ships no Codex installer of its own: it pins the oh-my-opencode payload
// exactly, and that payload is what a wrapper install runs. Null for a package that carries its own payload.
// Fork deviation: upstream follows the pin for any package other than oh-my-opencode. Here only the package named
// oh-my-openagent is followed, so lazycodex-ai or any other dependent of oh-my-opencode must ship its own installer.
export function wrappedPayloadSpec(manifest) {
  const pin = manifest?.dependencies?.["oh-my-opencode"]
  if (manifest?.name !== THIN_WRAPPER_NAME || typeof pin !== "string") return null
  const spec = `oh-my-opencode@${pin}`
  return /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(pin) && isSupportedPackageSpec(spec) ? spec : null
}

// The bin shim published by oh-my-openagent 5.1.88 through 5.1.92 (upstream packages/oh-my-openagent-wrapper/bin),
// byte for byte except for the bin name.
export function canonicalWrapperBinShim(binName) {
  return [
    "#!/usr/bin/env node",
    "// The launcher reads OMO_INVOCATION_NAME before argv[1], which names this file rather than the bin the user typed.",
    `process.env.OMO_INVOCATION_NAME ??= "${binName}"`,
    `// The payload records this as the distribution a Codex install came from (doctor's "Distribution:").`,
    `process.env.OMO_DISTRIBUTION_NAME = "${THIN_WRAPPER_NAME}"`,
    `await import("oh-my-opencode/bin/oh-my-opencode.js")`,
    "",
  ].join("\n")
}

// The published main/exports entry files: a re-export of the same oh-my-opencode subpath.
export function canonicalWrapperEntryShim(subpath) {
  const specifier = `oh-my-opencode${subpath}`
  return `export { default } from "${specifier}"\nexport * from "${specifier}"\n`
}

function readPackageFile(packageRoot, relativePath) {
  const filePath = resolve(packageRoot, String(relativePath))
  if (!filePath.startsWith(resolve(packageRoot) + sep) || !existsSync(filePath) || !statSync(filePath).isFile())
    return null
  const content = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n")
  return content.endsWith("\n") ? content : `${content}\n`
}

// [entry file, oh-my-opencode subpath] for main and every JavaScript export target; null for an unexpected shape.
function wrapperEntryFiles(manifest) {
  const entries = typeof manifest?.main === "string" ? [[manifest.main, ""]] : []
  const exportsMap = typeof manifest?.exports === "string" ? { ".": manifest.exports } : (manifest?.exports ?? {})
  if (typeof exportsMap !== "object" || Array.isArray(exportsMap)) return null
  for (const [key, target] of Object.entries(exportsMap)) {
    if (typeof target !== "string" && (typeof target !== "object" || target === null || Array.isArray(target)))
      return null
    const targets = typeof target === "string" ? [target] : Object.values(target)
    if (targets.some((value) => typeof value !== "string")) return null
    const files = targets.filter((value) => /\.[cm]?js$/.test(value))
    if (files.length > 0 && key !== "." && !/^\.\/[\w-]+$/.test(key)) return null
    for (const file of files) entries.push([file, key === "." ? "" : key.slice(1)])
  }
  return entries
}

// Fork deviation: the name alone does not make a wrapper. The extracted package must also have the exact published
// thin wrapper shape: no bundled `packages/` tree, at least one bin, every bin byte-identical to the canonical shim for
// its name, and main plus every JavaScript export byte-identical to the canonical re-export of its subpath (CRLF and
// a missing final newline are normalized), and no install lifecycle scripts. Anything else, even code that also
// mentions oh-my-opencode, is checked as a standalone package that must carry its own Codex installer.
export function hasThinWrapperShape(packageRoot, manifest) {
  if (existsSync(join(packageRoot, "packages"))) return false
  if (["preinstall", "install", "postinstall", "prepare"].some((hook) => manifest?.scripts?.[hook] !== undefined))
    return false
  const bins =
    typeof manifest?.bin === "string" ? [[manifest?.name, manifest.bin]] : Object.entries(manifest?.bin ?? {})
  if (bins.length === 0) return false
  const binsForward = bins.every(
    ([binName, binPath]) =>
      typeof binName === "string" &&
      /^[\w.-]+$/.test(binName) &&
      readPackageFile(packageRoot, binPath) === canonicalWrapperBinShim(binName),
  )
  const entries = wrapperEntryFiles(manifest)
  return (
    binsForward &&
    entries !== null &&
    entries.every(([file, subpath]) => readPackageFile(packageRoot, file) === canonicalWrapperEntryShim(subpath))
  )
}

/** Packs `packageSpec` into `workingDirectory` and returns the path of the one tarball it wrote. */
async function packPublishedTarball(packageSpec, workingDirectory) {
  if (!isSupportedPackageSpec(packageSpec)) {
    throw new Error(`refusing to pack an unrecognized package spec: ${packageSpec}`)
  }
  execFileSync("npm", ["pack", packageSpec, "--silent"], {
    cwd: workingDirectory,
    stdio: ["ignore", "inherit", "inherit"],
    shell: process.platform === "win32",
  })
  const packed = (await readdir(workingDirectory)).filter((entry) => entry.endsWith(".tgz"))
  if (packed.length !== 1)
    throw new Error(`npm pack ${packageSpec} produced ${packed.length} tarballs; expected exactly 1`)
  return join(workingDirectory, packed[0])
}

async function extractTarball(tarballPath, workingDirectory) {
  const extractedRoot = join(workingDirectory, "extracted")
  await mkdir(extractedRoot, { recursive: true })
  // Fork deviation: tar gets no path arguments. GNU tar under Git Bash on Windows reads an archive name with ':'
  // as host:path and unquotes backslash escapes in -C, so the archive is streamed on stdin into the cwd instead.
  const archive = openSync(tarballPath, "r")
  try {
    execFileSync("tar", ["-xzf", "-"], { cwd: extractedRoot, stdio: [archive, "inherit", "inherit"] })
  } finally {
    closeSync(archive)
  }
  return join(extractedRoot, "package")
}

async function runSmoke(argv) {
  const args = parseSmokeArgs(argv)
  if (args.packageSpec === null && args.tarballPath === null) {
    console.error("usage: node script/published-install-smoke.mjs --package=<spec> | --tarball=<path> [--keep]")
    return 2
  }

  const sandbox = await mkdtemp(join(tmpdir(), "omo-published-smoke-"))
  // The sandbox is always created here and never taken from the environment, so a caller's real
  // CODEX_HOME can never be written by this smoke.
  const codexHome = join(sandbox, "codex-home")
  const binDir = join(sandbox, "bin")
  await mkdir(codexHome, { recursive: true })
  await mkdir(binDir, { recursive: true })

  try {
    let tarballPath = args.tarballPath === null ? null : resolve(args.tarballPath)
    if (tarballPath === null) {
      const packageSpec = await resolveCommittedLatestSpec(args.packageSpec, registryWaitFromEnv(process.env))
      tarballPath = await packPublishedTarball(packageSpec, sandbox)
    }

    let packageRoot = await extractTarball(tarballPath, sandbox)
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"))
    let payloadSpec = wrappedPayloadSpec(manifest)
    if (payloadSpec !== null && !hasThinWrapperShape(packageRoot, manifest)) {
      console.log(`[smoke] ${manifest.name} pins ${payloadSpec} but is not a thin wrapper; checking its own payload`)
      payloadSpec = null
    }
    if (payloadSpec !== null) {
      console.log(`[smoke] ${args.packageSpec ?? tarballPath} wraps ${payloadSpec}; smoking that payload`)
      const payloadDir = join(sandbox, "payload")
      await mkdir(payloadDir, { recursive: true })
      packageRoot = await extractTarball(await packPublishedTarball(payloadSpec, payloadDir), payloadDir)
    }
    const installerPath = join(packageRoot, "packages", "omo-codex", "scripts", "install-dist", "install-local.mjs")
    if (!existsSync(installerPath)) {
      console.error(`published payload has no Codex installer at ${installerPath}`)
      return 1
    }

    const installer = await import(pathToFileURL(installerPath).href)
    const result = await installer.installMarketplaceLocally({
      repoRoot: packageRoot,
      autonomousPermissions: true,
      env: { ...process.env, CODEX_HOME: codexHome, CODEX_LOCAL_BIN_DIR: binDir },
      log: (message) => console.log(`[smoke] ${message}`),
    })

    const pluginPath = result.installed[0]?.path
    if (pluginPath === undefined) {
      console.error("published payload installed no plugin")
      return 1
    }

    const missing = findMissingInstalledArtifacts(pluginPath)
    if (missing.length > 0) {
      console.error(`installed plugin is missing ${missing.length} required artifact(s):`)
      for (const relativePath of missing) console.error(`  ${relativePath}`)
      return 1
    }

    console.log(`published install smoke OK (${result.installed.length} plugin(s), ${pluginPath})`)
    return 0
  } catch (error) {
    console.error(`published install smoke failed: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  } finally {
    if (!args.keep) await rm(sandbox, { recursive: true, force: true })
  }
}

const invokedPath = process.argv[1] === undefined ? null : pathToFileURL(resolve(process.argv[1])).href
if (invokedPath === import.meta.url) {
  process.exitCode = await runSmoke(process.argv.slice(2))
}
