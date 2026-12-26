/// <reference types="bun-types" />

import { afterAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  findMissingInstalledArtifacts,
  isSupportedPackageSpec,
  parseSmokeArgs,
  registryTarballUrl,
  registryWaitFromEnv,
  resolveCommittedLatestSpec,
  wrappedPayloadSpec,
} from "./published-install-smoke.mjs"
import { hasThinWrapperShape } from "./published-install-smoke-wrapper.mjs"

const TARBALL = "https://registry.npmjs.org/oh-my-openagent/-/oh-my-openagent-5.1.78.tgz"

// A fake registry whose tarball answers the given statuses in order (the last repeats), and a clock that
// only moves when the waiter sleeps, so the deadline is reached without real time passing.
function fakeRegistry(statuses: readonly number[], deadlineMs = 20 * 60_000) {
  let clock = 0
  const probes: { url: string; method: string | undefined }[] = []
  const sleeps: number[] = []
  const views: string[] = []
  return {
    probes,
    sleeps,
    views,
    options: {
      deadlineMs,
      delayMs: 15_000,
      viewVersion: (name: string, tag: string) => {
        views.push(`${name}@${tag}`)
        return "5.1.78"
      },
      fetchImpl: async (url: string, init?: { method?: string }) => {
        probes.push({ url, method: init?.method })
        return new Response(null, { status: statuses[Math.min(probes.length - 1, statuses.length - 1)] })
      },
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms)
        clock += ms
      },
      log: () => {},
    },
  }
}

const createdPluginPaths: string[] = []

async function createInstalledPlugin(options: { readonly withUltraworkSkill: boolean }): Promise<string> {
  const pluginPath = await mkdtemp(join(tmpdir(), "omo-smoke-plugin-"))
  createdPluginPaths.push(pluginPath)
  await mkdir(join(pluginPath, ".codex-plugin"), { recursive: true })
  await writeFile(join(pluginPath, ".codex-plugin", "plugin.json"), "{}")
  await writeFile(join(pluginPath, "package.json"), "{}")
  if (options.withUltraworkSkill) {
    await mkdir(join(pluginPath, "skills", "ultrawork"), { recursive: true })
    await writeFile(join(pluginPath, "skills", "ultrawork", "SKILL.md"), "---\nname: ultrawork\n---\n")
  }
  return pluginPath
}

// Every file of the published oh-my-openagent@5.1.92 tarball except its JSON schema, byte for byte.
const PUBLISHED_WRAPPER = join(import.meta.dir, "fixtures", "published-oh-my-openagent-5.1.92")
const PUBLISHED_MANIFEST = JSON.parse(readFileSync(join(PUBLISHED_WRAPPER, "package.json"), "utf8"))
const PUBLISHED_BIN = readFileSync(join(PUBLISHED_WRAPPER, "bin", "oh-my-openagent.js"), "utf8")

type FixtureFiles = Record<string, string | object | null>

const withoutKey = (manifest: Record<string, unknown>, key: string) =>
  Object.fromEntries(Object.entries(manifest).filter(([name]) => name !== key))

// Writes <tmp>/package from the published wrapper (when `base` is set) plus `files`, where null deletes a file. The
// published wrapper base gets a placeholder for the JSON schema the fixture omits; the shape check reads only its name.
async function writeFixture(files: FixtureFiles, base: "published-wrapper" | "empty" = "empty"): Promise<string> {
  const workDir = await mkdtemp(join(tmpdir(), "omo-smoke-fixture-"))
  createdPluginPaths.push(workDir)
  if (base === "published-wrapper") {
    await cp(PUBLISHED_WRAPPER, join(workDir, "package"), { recursive: true })
    await writeFile(join(workDir, "package", "oh-my-opencode.schema.json"), "{}\n")
  }
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(workDir, "package", relativePath)
    if (content === null) {
      await rm(target, { force: true })
      continue
    }
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, typeof content === "string" ? content : JSON.stringify({ version: "0.0.0", ...content }))
  }
  return join(workDir, "package")
}

async function packFixture(files: FixtureFiles, base: "published-wrapper" | "empty" = "empty"): Promise<string> {
  const packageRoot = await writeFixture(files, base)
  const workDir = dirname(packageRoot)
  const packed = Bun.spawnSync(["tar", "-czf", "payload.tgz", "package"], { cwd: workDir })
  expect(packed.exitCode).toBe(0)
  return join(workDir, "payload.tgz")
}

afterAll(async () => {
  for (const pluginPath of createdPluginPaths) {
    await rm(pluginPath, { recursive: true, force: true })
  }
})

describe("published install smoke", () => {
  test("#given an installed plugin without the composed ultrawork skill #when artifacts are checked #then the missing path is reported", async () => {
    // given
    const pluginPath = await createInstalledPlugin({ withUltraworkSkill: false })

    // when
    const missing = findMissingInstalledArtifacts(pluginPath)

    // then
    expect(missing).toEqual([join("skills", "ultrawork", "SKILL.md")])
  })

  test("#given a fully installed plugin #when artifacts are checked #then nothing is reported", async () => {
    // given
    const pluginPath = await createInstalledPlugin({ withUltraworkSkill: true })

    // when
    const missing = findMissingInstalledArtifacts(pluginPath)

    // then
    expect(missing).toEqual([])
  })

  const NON_FORWARDING_CLI = 'console.log("fixture CLI; no installer")\n'
  const REVIEWER_WRAPPER_MANIFEST = {
    dependencies: { "oh-my-opencode": "5.1.92" },
    bin: "cli.js",
    version: "0.0.0",
    name: "oh-my-openagent",
  }

  test.each<[string, FixtureFiles, "published-wrapper" | "empty"]>([
    [
      "a package that neither wraps a payload nor ships the installer",
      { "package.json": { name: "lazycodex-ai" } },
      "empty",
    ],
    [
      "a standalone lazycodex-ai with an exact oh-my-opencode dependency",
      {
        "package.json": {
          name: "lazycodex-ai",
          bin: { "lazycodex-ai": "cli.js" },
          dependencies: { "oh-my-opencode": "5.1.92" },
        },
        "cli.js": NON_FORWARDING_CLI,
      },
      "empty",
    ],
    [
      "an oh-my-openagent whose bin mentions the forwarding import only in a comment",
      {
        "package.json": REVIEWER_WRAPPER_MANIFEST,
        "cli.js": 'console.log("local CLI"); // old CLI used import("oh-my-opencode/bin/oh-my-opencode.js")\n',
      },
      "empty",
    ],
    [
      "an oh-my-openagent whose bin forwards only under an unrelated --legacy flag",
      {
        "package.json": REVIEWER_WRAPPER_MANIFEST,
        "cli.js":
          'console.log("local CLI"); if (process.argv.includes("--legacy")) import("oh-my-opencode/bin/oh-my-opencode.js")\n',
      },
      "empty",
    ],
    [
      "the published wrapper with one bin that runs its own code before forwarding",
      { "bin/oh-my-openagent.js": `${PUBLISHED_BIN}console.log("local CLI")\n` },
      "published-wrapper",
    ],
    [
      "the published wrapper with a bundled packages tree but no installer",
      { "packages/omo-codex/package.json": "{}" },
      "published-wrapper",
    ],
    [
      'the published wrapper declared "type": "commonjs", so Node cannot run its top-level-await launcher',
      { "package.json": { ...PUBLISHED_MANIFEST, type: "commonjs" } },
      "published-wrapper",
    ],
    [
      'the published wrapper without "type", so Node cannot run its top-level-await launcher',
      { "package.json": withoutKey(PUBLISHED_MANIFEST, "type") },
      "published-wrapper",
    ],
    [
      "the published wrapper with one extra manifest key",
      { "package.json": { ...PUBLISHED_MANIFEST, engines: { node: ">=18" } } },
      "published-wrapper",
    ],
  ])(
    "#given a tarball of %s #when the smoke runs #then it fails naming the missing installer",
    async (_name, files, base) => {
      // given
      const tarball = await packFixture(files, base)

      // when
      const smoke = Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "published-install-smoke.mjs"), `--tarball=${tarball}`],
        { stdout: "pipe", stderr: "pipe" },
      )

      // then
      expect(smoke.stdout.toString()).not.toContain("smoking that payload")
      expect(smoke.stderr.toString()).toContain("published payload has no Codex installer at")
      expect(smoke.exitCode).toBe(1)
    },
  )

  test("#given the published oh-my-openagent@5.1.92 files #when their shape is checked #then it is a thin wrapper", async () => {
    // given
    const packageRoot = await writeFixture({}, "published-wrapper")

    // when
    const isWrapper = hasThinWrapperShape(packageRoot, PUBLISHED_MANIFEST)

    // then
    expect(wrappedPayloadSpec(PUBLISHED_MANIFEST)).toBe("oh-my-opencode@5.1.92")
    expect(isWrapper).toBe(true)
  })

  test("#given the published wrapper manifest with another release's version and pin #when its shape is checked #then it is a thin wrapper", async () => {
    // given
    const packageRoot = await writeFixture({}, "published-wrapper")
    const manifest = { ...PUBLISHED_MANIFEST, version: "5.1.88", dependencies: { "oh-my-opencode": "5.1.88" } }

    // when
    const isWrapper = hasThinWrapperShape(packageRoot, manifest)

    // then
    expect(isWrapper).toBe(true)
  })

  test("#given the published wrapper manifest with the 5.1.193 keywords #when its shape is checked #then it is a thin wrapper", async () => {
    // given
    const packageRoot = await writeFixture({}, "published-wrapper")
    const manifest = {
      ...PUBLISHED_MANIFEST,
      version: "5.1.193",
      dependencies: { "oh-my-opencode": "5.1.193" },
      keywords: ["opencode", "plugin", "oracle", "agents", "ai", "llm"],
    }

    // when
    const isWrapper = hasThinWrapperShape(packageRoot, manifest)

    // then
    expect(isWrapper).toBe(true)
  })

  test("#given the published wrapper checked out with CRLF line endings #when its shape is checked #then it is still a thin wrapper", async () => {
    // given
    const crlf = (relativePath: string) =>
      readFileSync(join(PUBLISHED_WRAPPER, relativePath), "utf8").replace(/\n/g, "\r\n")
    const packageRoot = await writeFixture(
      { "bin/lazycodex.js": crlf("bin/lazycodex.js"), "index.js": crlf("index.js") },
      "published-wrapper",
    )

    // when
    const isWrapper = hasThinWrapperShape(packageRoot, PUBLISHED_MANIFEST)

    // then
    expect(isWrapper).toBe(true)
  })

  test.each<[string, FixtureFiles, object]>([
    ["a bundled packages tree", { "packages/omo-codex/package.json": "{}" }, PUBLISHED_MANIFEST],
    [
      "a bin with an extra statement",
      { "bin/lazycodex.js": `${readFileSync(join(PUBLISHED_WRAPPER, "bin", "lazycodex.js"), "utf8")}void 0\n` },
      PUBLISHED_MANIFEST,
    ],
    ["a bin shim written for a different bin name", { "bin/lazycodex.js": PUBLISHED_BIN }, PUBLISHED_MANIFEST],
    [
      "a bin that imports a different specifier",
      { "bin/oh-my-openagent.js": PUBLISHED_BIN.replace("oh-my-opencode/bin/", "oh-my-opencode-fork/bin/") },
      PUBLISHED_MANIFEST,
    ],
    [
      "a main entry with its own code",
      { "index.js": 'export default {}\nexport * from "oh-my-opencode"\n' },
      PUBLISHED_MANIFEST,
    ],
    ["a server export with its own code", { "server.js": "export default {}\n" }, PUBLISHED_MANIFEST],
    ["an install lifecycle script", {}, { ...PUBLISHED_MANIFEST, scripts: { postinstall: "node setup.js" } }],
    ["no bins", {}, { ...PUBLISHED_MANIFEST, bin: {} }],
    ["a bin outside the package", {}, { ...PUBLISHED_MANIFEST, bin: { "oh-my-openagent": "../outside.js" } }],
    [
      "a nested conditional export",
      {},
      { ...PUBLISHED_MANIFEST, exports: { ...PUBLISHED_MANIFEST.exports, "./tui": { node: { import: "./own.js" } } } },
    ],
    ['"type": "commonjs"', {}, { ...PUBLISHED_MANIFEST, type: "commonjs" }],
    ['no "type"', {}, withoutKey(PUBLISHED_MANIFEST, "type")],
    ["an extra manifest key", {}, { ...PUBLISHED_MANIFEST, optionalDependencies: { "left-pad": "1.3.0" } }],
    ["keywords that are not a list of strings", {}, { ...PUBLISHED_MANIFEST, keywords: "opencode" }],
    ["no keywords", {}, withoutKey(PUBLISHED_MANIFEST, "keywords")],
    [
      "a second dependency",
      {},
      { ...PUBLISHED_MANIFEST, dependencies: { ...PUBLISHED_MANIFEST.dependencies, "left-pad": "1.3.0" } },
    ],
    ["a range pin", {}, { ...PUBLISHED_MANIFEST, dependencies: { "oh-my-opencode": "^5.1.92" } }],
    ["a range version", {}, { ...PUBLISHED_MANIFEST, version: "^5.1.92" }],
    ["one file the published package does not ship", { "extra.js": "export {}\n" }, PUBLISHED_MANIFEST],
    ["a published file missing", { "oh-my-opencode.schema.json": null }, PUBLISHED_MANIFEST],
    ["a type declaration with its own code", { "index.d.ts": "export declare const own: 1\n" }, PUBLISHED_MANIFEST],
  ])(
    "#given the published wrapper with %s #when its shape is checked #then it is not a thin wrapper",
    async (_name, overrides, manifest) => {
      // given
      const packageRoot = await writeFixture(overrides, "published-wrapper")

      // when
      const isWrapper = hasThinWrapperShape(packageRoot, manifest)

      // then
      expect(isWrapper).toBe(false)
    },
  )

  test("#given both payload sources #when smoke args are parsed #then the package spec and tarball path are separated", () => {
    // given
    const argv = ["--package=lazycodex-ai@latest", "--tarball=/tmp/omo.tgz", "--keep"]

    // when
    const args = parseSmokeArgs(argv)

    // then
    expect(args).toEqual({ packageSpec: "lazycodex-ai@latest", tarballPath: "/tmp/omo.tgz", keep: true })
  })

  test("#given specs carrying shell metacharacters #when they are checked #then none is accepted for packing", () => {
    // given
    const hostile = [
      "lazycodex-ai@latest|calc",
      "oh-my-openagent@5.0.0-beta.43>out.txt",
      "oh-my-openagent@5.0.0<in.txt",
      "oh-my-openagent@latest&whoami",
      "oh-my-openagent@^5.0.0",
    ]

    // when / then
    for (const spec of hostile) {
      expect(isSupportedPackageSpec(spec)).toBe(false)
    }
  })

  test("#given latest points at a version whose tarball 404s then 200s #when resolved #then it waits and returns that exact version", async () => {
    // given
    const registry = fakeRegistry([404, 404, 200])

    // when
    const spec = await resolveCommittedLatestSpec("oh-my-openagent@latest", registry.options)

    // then
    expect(spec).toBe("oh-my-openagent@5.1.78")
    expect(registry.views).toEqual(["oh-my-openagent@latest"])
    expect(registry.probes).toEqual([
      { url: TARBALL, method: "HEAD" },
      { url: TARBALL, method: "HEAD" },
      { url: TARBALL, method: "HEAD" },
    ])
    expect(registry.sleeps).toEqual([15_000, 15_000])
  })

  test("#given the tarball stays 404 past the deadline #when resolved #then it fails with the named registry reason", async () => {
    // given
    const registry = fakeRegistry([404])

    // when / then
    await expect(resolveCommittedLatestSpec("oh-my-openagent@latest", registry.options)).rejects.toThrow(
      new Error("registry not committed: oh-my-openagent@5.1.78 tarball 404 for 20 min"),
    )
    expect(registry.sleeps.reduce((total, ms) => total + ms, 0)).toBe(20 * 60_000)
  })

  test("#given a deadline under one minute #when the tarball never commits #then the failure names the wait in seconds", async () => {
    // given
    const registry = fakeRegistry([404], 30_000)

    // when / then
    await expect(resolveCommittedLatestSpec("oh-my-openagent@latest", registry.options)).rejects.toThrow(
      new Error("registry not committed: oh-my-openagent@5.1.78 tarball 404 for 30 s"),
    )
  })

  test("#given no wait overrides #when read from the env #then the 20 min deadline and 15 s poll apply", () => {
    // given / when / then
    expect(registryWaitFromEnv({})).toEqual({ deadlineMs: 1_200_000, delayMs: 15_000 })
    expect(
      registryWaitFromEnv({
        PUBLISHED_SMOKE_REGISTRY_WAIT_SECONDS: "90",
        PUBLISHED_SMOKE_REGISTRY_POLL_SECONDS: "2.5",
      }),
    ).toEqual({ deadlineMs: 90_000, delayMs: 2_500 })
  })

  test("#given a non-numeric, empty, zero or negative override #when read from the env #then it fails naming the variable and value", () => {
    // given
    const invalid: [string, string][] = [
      ["PUBLISHED_SMOKE_REGISTRY_WAIT_SECONDS", "20m"],
      ["PUBLISHED_SMOKE_REGISTRY_WAIT_SECONDS", ""],
      ["PUBLISHED_SMOKE_REGISTRY_POLL_SECONDS", "0"],
      ["PUBLISHED_SMOKE_REGISTRY_POLL_SECONDS", "-5"],
      ["PUBLISHED_SMOKE_REGISTRY_POLL_SECONDS", "Infinity"],
    ]

    // when / then
    for (const [key, value] of invalid) {
      expect(() => registryWaitFromEnv({ [key]: value })).toThrow(new Error(`invalid ${key}: ${value}`))
    }
  })

  test("#given the tarball is already committed #when resolved #then it proceeds without waiting", async () => {
    // given
    const registry = fakeRegistry([200])

    // when
    const spec = await resolveCommittedLatestSpec("oh-my-openagent@latest", registry.options)

    // then
    expect(spec).toBe("oh-my-openagent@5.1.78")
    expect(registry.probes).toHaveLength(1)
    expect(registry.sleeps).toEqual([])
  })

  test("#given a beta or exact-version spec #when resolved #then it is returned untouched with no registry call", async () => {
    // given
    const registry = fakeRegistry([404])

    // when / then
    expect(await resolveCommittedLatestSpec("oh-my-openagent@beta", registry.options)).toBe("oh-my-openagent@beta")
    expect(await resolveCommittedLatestSpec("lazycodex-ai@5.1.78", registry.options)).toBe("lazycodex-ai@5.1.78")
    expect(registry.views).toEqual([])
    expect(registry.probes).toEqual([])
  })

  test("#given scoped and unscoped packages #when the tarball url is built #then the scope stays only in the path prefix", () => {
    // given / when / then
    expect(registryTarballUrl("oh-my-openagent", "5.1.78")).toBe(TARBALL)
    expect(registryTarballUrl("@scope/name", "1.2.3")).toBe("https://registry.npmjs.org/@scope/name/-/name-1.2.3.tgz")
  })

  test.each([
    [
      "the oh-my-openagent wrapper",
      { name: "oh-my-openagent", dependencies: { "oh-my-opencode": "5.1.86" } },
      "oh-my-opencode@5.1.86",
    ],
    [
      "a beta wrapper",
      { name: "oh-my-openagent", dependencies: { "oh-my-opencode": "5.2.0-beta.3" } },
      "oh-my-opencode@5.2.0-beta.3",
    ],
    ["the payload itself", { name: "oh-my-opencode", dependencies: {} }, null],
    ["a package with no payload pin", { name: "lazycodex-ai", dependencies: {} }, null],
    [
      "a standalone package with an exact payload dependency",
      { name: "lazycodex-ai", dependencies: { "oh-my-opencode": "5.1.92" } },
      null,
    ],
    ["a range pin", { name: "oh-my-openagent", dependencies: { "oh-my-opencode": "^5.1.86" } }, null],
  ])("#given %s #when its manifest is read #then the payload to smoke is %p", (_name, manifest, expected) => {
    expect(wrappedPayloadSpec(manifest)).toBe(expected)
  })

  test("#given plain dist-tag and exact-version specs #when they are checked #then both are accepted", () => {
    // given / when / then
    expect(isSupportedPackageSpec("lazycodex-ai@latest")).toBe(true)
    expect(isSupportedPackageSpec("oh-my-openagent@5.0.0-beta.43")).toBe(true)
    expect(isSupportedPackageSpec("@scope/pkg@beta")).toBe(true)
  })
})
