import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

// Regression for lazycodex#111: the script must resolve `typescript` from the
// caller project (cwd), not from the script's own location, so it works when
// executed from an installed `~/.codex/...` skill cache.

const scriptSource = join(import.meta.dir, "check-no-excuse-rules.ts")
const repoRequire = createRequire(import.meta.url)
const typescriptPackageDir = dirname(repoRequire.resolve("typescript/package.json"))

let tempRoot = ""
let cachedScript = ""
let callerDir = ""
let callerWithoutTypescriptDir = ""
let sizeDir = ""

// The first run does a cold TypeScript program load in a spawned subprocess, which can exceed
// bun test's 5s default. This bounds the subprocess; it does not wait on wall-clock time.
setDefaultTimeout(60_000)

function runNoExcuse(cwd: string, target: string) {
  return spawnSync(process.execPath, ["--no-install", cachedScript, target], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  })
}

describe("#given the no-excuse script is executed from an installed ~/.codex-style skill cache", () => {
  beforeAll(() => {
    // given a cache copy of the script outside any project, and two caller projects:
    // one providing node_modules/typescript, one without typescript at all
    tempRoot = mkdtempSync(join(tmpdir(), "no-excuse-cache-repro-"))
    const cacheDir = join(tempRoot, ".codex", "skills", "programming", "scripts", "typescript")
    mkdirSync(cacheDir, { recursive: true })
    cachedScript = join(cacheDir, "check-no-excuse-rules.ts")
    copyFileSync(scriptSource, cachedScript)

    callerDir = join(tempRoot, "caller-project")
    mkdirSync(join(callerDir, "node_modules"), { recursive: true })
    symlinkSync(typescriptPackageDir, join(callerDir, "node_modules", "typescript"), "junction")
    writeFileSync(join(callerDir, "clean.ts"), "export const answer: number = 42\n")
    writeFileSync(join(callerDir, "violating.ts"), "const x = foo as any\nexport default x\n")

    callerWithoutTypescriptDir = join(tempRoot, "caller-without-typescript")
    mkdirSync(callerWithoutTypescriptDir, { recursive: true })
    writeFileSync(join(callerWithoutTypescriptDir, "clean.ts"), "export const answer: number = 42\n")

    sizeDir = join(tempRoot, "size-project")
    mkdirSync(join(sizeDir, "node_modules"), { recursive: true })
    symlinkSync(typescriptPackageDir, join(sizeDir, "node_modules", "typescript"), "junction")
    writeFileSync(
      join(sizeDir, "250.ts"),
      Array.from({ length: 250 }, (_, index) => `export const line${index} = ${index}`).join("\n") + "\n",
    )
    writeFileSync(
      join(sizeDir, "251.ts"),
      Array.from({ length: 251 }, (_, index) => `export const line${index} = ${index}`).join("\n") + "\n",
    )
  })

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  test("#when run as documented from a folder with no node_modules #then it reports the missing typescript and Bun fetches nothing", async () => {
    // given a registry that records whatever Bun's auto-install would ask for
    const requests: string[] = []
    const registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        requests.push(new URL(request.url).pathname)
        return new Response("not found", { status: 404 })
      },
    })
    try {
      // when: no --no-install, and an empty package cache so nothing is served from disk
      const child = Bun.spawn([process.execPath, cachedScript, "clean.ts"], {
        cwd: callerWithoutTypescriptDir,
        env: {
          ...process.env,
          BUN_CONFIG_REGISTRY: registry.url.href,
          BUN_INSTALL_CACHE_DIR: join(tempRoot, "empty-install-cache"),
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stderr, status] = await Promise.all([new Response(child.stderr).text(), child.exited])

      // then
      expect(requests).toEqual([])
      expect(stderr).toContain('cannot resolve "typescript" from the caller project')
      expect(status).toBe(2)
    } finally {
      await registry.stop(true)
    }
  })

  test("#when the caller project provides typescript #then it resolves the caller's typescript and exits 0", () => {
    // when no-excuse runs from the cache copy against the caller project
    const result = runNoExcuse(callerDir, "clean.ts")

    // then the caller's own typescript is used and the clean file passes
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("No violations in 1 file(s).")
  })

  test("#when a checked file violates the rules #then violations are still reported with exit 1", () => {
    // when no-excuse runs against a file containing `as any`
    const result = runNoExcuse(callerDir, "violating.ts")

    // then the existing CLI behavior is unchanged
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[no-any-assertion]")
  })

  test("#when the caller project genuinely lacks typescript #then it fails with a clear error and exit 2", () => {
    // when no-excuse runs from a caller project with no local typescript
    const result = runNoExcuse(callerWithoutTypescriptDir, "clean.ts")

    // then it reports the resolution problem instead of crashing mid-analysis
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('cannot resolve "typescript" from the caller project')
  })

  test("#when pure LOC is at the ceiling #then 250 passes and 251 reports oversized-file", () => {
    const passing = runNoExcuse(sizeDir, "250.ts")
    expect(passing.status).toBe(0)
    expect(passing.stdout).toContain("No violations in 1 file(s).")

    const failing = runNoExcuse(sizeDir, "251.ts")
    expect(failing.status).toBe(1)
    expect(failing.stderr).toContain("[oversized-file]")
  })

  const exports251 = Array.from({ length: 251 }, (_, index) => `export const line${index} = ${index}`).join("\n")

  function checkSize(name: string, header: string) {
    writeFileSync(join(sizeDir, name), `${header}\n${exports251}\n`)
    return runNoExcuse(sizeDir, name)
  }

  test("#when literals hold comment openers #then the following lines still count", () => {
    const result = checkSize("openers.ts", 'export const a = "/*"\nexport const b = `${a} /*`\nexport const c = /[/*]/')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[oversized-file]")
  })

  test("#when SIZE_OK has no reason #then it does not exempt the file", () => {
    const result = checkSize("reasonless.ts", "// allow: SIZE_OK")

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[oversized-file]")
  })

  test("#when SIZE_OK sits inside a string #then it does not exempt the file", () => {
    const result = checkSize("in-string.ts", 'export const note = "// allow: SIZE_OK - not a marker"')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[oversized-file]")
  })

  test.each([
    ["CR", "\r"],
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
  ])("#when lines end in %s #then every line counts and ends a comment", (label, terminator) => {
    const name = `terminator-${label}.ts`
    writeFileSync(
      join(sizeDir, name),
      ["// header", "/* block", "*/", exports251.replaceAll("\n", terminator)].join(terminator),
    )

    const result = runNoExcuse(sizeDir, name)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[oversized-file]")
  })

  test("#when SIZE_OK carries a reason #then it exempts the file", () => {
    const result = checkSize("reasoned.ts", "// allow: SIZE_OK \u2014 generated table")

    expect(result.status).toBe(0)
  })

  test("#when the caller's typescript exports the 7.1 layout #then it resolves and checks", () => {
    // given a caller whose typescript exposes ./async and ./ast instead of ./unstable/*
    const layoutDir = join(tempRoot, "layout-71-project")
    const packageDir = join(layoutDir, "node_modules", "typescript")
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ name: "typescript", exports: { "./async": "./async.cjs", "./ast": "./ast.cjs" } }),
    )
    // 7.1 also replaced the public API.updateSnapshot with API.createSnapshot
    const installed = (subpath: string) => JSON.stringify(repoRequire.resolve(`typescript/unstable/${subpath}`))
    writeFileSync(join(packageDir, "ast.cjs"), `module.exports = require(${installed("ast")})\n`)
    writeFileSync(
      join(packageDir, "async.cjs"),
      [
        `const { API } = require(${installed("async")})`,
        "module.exports.API = class {",
        "  constructor(options) { this.api = new API(options) }",
        "  createSnapshot(params) { return this.api.updateSnapshot(params) }",
        "  close() { return this.api.close() }",
        "}",
        "",
      ].join("\n"),
    )
    writeFileSync(join(layoutDir, "violating.ts"), "const x = foo as any\nexport default x\n")

    const result = runNoExcuse(layoutDir, "violating.ts")

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[no-any-assertion]")
  })
})
