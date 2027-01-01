import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cleanupCodexLight } from "./codex-cleanup"
import { linkCachedPluginAgents } from "./link-cached-plugin-agents"

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const REGISTERED = '[agents.default]\nconfig_file = "./agents/default.toml"\n'
const OTHERS = 'model = "gpt-5"\n\n[agents.mine]\nconfig_file = "./agents/mine.toml"\n'

/** A Codex home with the roles a real installation links, and their registration. */
async function installed(config = `${OTHERS}\n${REGISTERED}`) {
  const root = await mkdtemp(join(tmpdir(), "omo-codex-default-role-"))
  roots.push(root)
  const codexHome = join(root, "codex")
  const pluginRoot = join(codexHome, "plugins", "cache", "sisyphuslabs", "omo", "1.0.0")
  const bundled = join(pluginRoot, "components", "ultrawork", "agents")
  await mkdir(bundled, { recursive: true })
  await writeFile(join(bundled, "lazycodex-worker-medium.toml"), 'name = "lazycodex-worker-medium"\nmodel = "gpt-5"\n')
  await linkCachedPluginAgents({ codexHome, pluginRoot })
  const configPath = join(codexHome, "config.toml")
  await writeFile(configPath, config)
  const agents = join(codexHome, "agents")
  return {
    agents,
    role: join(agents, "default.toml"),
    receipt: join(agents, ".lazycodex-default.sha256"),
    manifest: join(pluginRoot, ".installed-agents.json"),
    uninstall: () =>
      cleanupCodexLight({ codexHome, binDir: join(root, "bin"), projectDirectory: root, homeDirectory: root, env: {} }),
    config: () => readFile(configPath, "utf8"),
  }
}

describe("uninstall and the default agent role (#17952)", () => {
  test.each([
    ["with its manifest", false],
    ["without its manifest", true],
  ])("#given our untouched role %s #when cleanup runs #then nothing of ours is left", async (_, withoutManifest) => {
    const home = await installed()
    if (withoutManifest) await rm(home.manifest)

    const result = await home.uninstall()

    expect(result.removedAgentLinks).toContain(home.role)
    expect(result.skippedAgentLinks).toEqual([])
    // Without the manifest nothing names the other roles; they stay, as before.
    expect((await readdir(home.agents)).filter((name) => /default|\.lazycodex/.test(name))).toEqual([])
    expect(await home.config()).toBe(OTHERS)
    expect(await readFile(result.configBackupPath ?? "", "utf8")).toContain(REGISTERED)
  })

  test("#given our role already deleted by hand #when cleanup runs #then its receipt and registration go too", async () => {
    const home = await installed()
    await rm(home.role)

    await home.uninstall()

    expect(existsSync(home.receipt)).toBe(false)
    expect(await home.config()).toBe(OTHERS)
  })

  test.each<[string, (home: Awaited<ReturnType<typeof installed>>) => Promise<void>, boolean]>([
    ["an edited role", (home) => writeFile(home.role, 'name = "default"\nmodel = "mine"\n'), true],
    ["a role without a receipt", (home) => rm(home.receipt), false],
    [
      "a link in place of the role",
      async (home) => {
        await rename(home.role, join(home.agents, "elsewhere.toml"))
        await symlink(join(home.agents, "elsewhere.toml"), home.role)
      },
      true,
    ],
  ])(
    "#given %s #when cleanup runs #then it stays with its registration and is reported",
    async (_, change, receiptStays) => {
      const home = await installed()
      await change(home)
      const before = await readFile(home.role, "utf8")

      const result = await home.uninstall()

      expect(result.skippedAgentLinks).toEqual([home.role])
      expect(await readFile(home.role, "utf8")).toBe(before)
      expect(existsSync(home.receipt)).toBe(receiptStays)
      expect(await home.config()).toContain(REGISTERED)
    },
  )

  test.each([
    ["a key of their own", 'description = "mine"\n'],
    ["a table of their own", '\n[agents.default.extra]\nnote = "mine"\n'],
  ])(
    "#given a person added %s to our registration #when cleanup runs #then both stay and the role is reported",
    async (_, added) => {
      const config = `${OTHERS}\n${REGISTERED}${added}`
      const home = await installed(config)

      const result = await home.uninstall()

      expect(result.skippedAgentLinks).toEqual([home.role])
      expect(result.removedAgentLinks).not.toContain(home.role)
      expect(existsSync(home.role)).toBe(true)
      expect(existsSync(home.receipt)).toBe(true)
      expect(await home.config()).toBe(config)
    },
  )

  test("#given our role but a registration that points elsewhere #when cleanup runs #then only the role goes", async () => {
    const foreign = '[agents.default]\nconfig_file = "/other/default.toml"\n'
    const home = await installed(foreign)

    await home.uninstall()

    expect(existsSync(home.role)).toBe(false)
    expect(await home.config()).toBe(foreign)
  })
})
