import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("a process the launcher started with runtime options", () => {
  test("#given the options on its own start line #when it starts the engine #then every child gets them before the entry", () => {
    // given
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "rpc-runtime-args-")))
    roots.push(root)
    const [config, tsconfig, shim] = [join(root, "own.toml"), join(root, "own.json"), join(root, "senpi")]
    const engine = join(root, "node_modules", "@code-yeongyu", "senpi")
    mkdirSync(join(engine, "dist"), { recursive: true })
    writeFileSync(config, "")
    writeFileSync(tsconfig, "{}")
    writeFileSync(shim, "")
    writeFileSync(join(engine, "package.json"), JSON.stringify({ version: "2026.1.1", bin: { senpi: "dist/cli.js" } }))
    writeFileSync(join(engine, "dist", "cli.js"), "")
    const options = [`--config=${config}`, "--no-env-file", `--tsconfig-override=${tsconfig}`]
    const script = join(import.meta.dir, "__fixtures__", "print-child-args.ts")

    // when
    const result = spawnSync(process.execPath, [...options, script, shim], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    })

    // then
    expect(result.stderr).toBe("")
    const lines = JSON.parse(result.stdout) as Record<"child" | "models" | "shim", string[]>
    expect(lines.child.slice(0, 4)).toEqual([...options, "/engine/rpc-entry.js"])
    expect(lines.models.slice(0, 3)).toEqual(options)
    expect(lines.models[3]?.replaceAll("\\", "/")).toEndWith("/engine/cli.js")
    expect(lines.shim.slice(0, 4)).toEqual([...options, join(engine, "dist", "cli.js")])
  })

  test("#given Bun started without runtime options #when it starts the engine #then the children read no configuration of the folder", () => {
    // given
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "rpc-runtime-args-")))
    roots.push(root)
    const shim = join(root, "senpi")
    const engine = join(root, "node_modules", "@code-yeongyu", "senpi")
    mkdirSync(join(engine, "dist"), { recursive: true })
    writeFileSync(shim, "")
    writeFileSync(join(engine, "package.json"), JSON.stringify({ version: "2026.1.1", bin: { senpi: "dist/cli.js" } }))
    writeFileSync(join(engine, "dist", "cli.js"), "")
    writeFileSync(join(root, "bunfig.toml"), 'preload = ["./preload.ts"]\n')
    writeFileSync(join(root, "preload.ts"), 'console.log("project preload")\n')
    const script = join(import.meta.dir, "__fixtures__", "print-child-args.ts")
    const nothing = process.platform === "win32" ? "\\\\.\\NUL" : "/dev/null"
    const options = [`--config=${nothing}`, "--no-env-file", `--tsconfig-override=${nothing}`]

    // when
    const result = spawnSync(process.execPath, [script, shim], { encoding: "utf8", timeout: 20_000, windowsHide: true })
    const lines = JSON.parse(result.stdout) as Record<"child" | "models" | "shim", string[]>
    const probe = join(root, "probe.mjs")
    writeFileSync(probe, 'console.log("own")\n')
    const child = spawnSync(process.execPath, [...lines.child.slice(0, 3), probe], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    })

    // then
    expect(lines.child.slice(0, 4)).toEqual([...options, "/engine/rpc-entry.js"])
    expect(lines.models.slice(0, 3)).toEqual(options)
    expect(lines.shim.slice(0, 4)).toEqual([...options, join(engine, "dist", "cli.js")])
    expect(child.stdout.trim()).toBe("own")
  })
})
