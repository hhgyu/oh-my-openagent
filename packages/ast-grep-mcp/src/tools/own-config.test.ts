import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"

import { executeRewrite } from "./rewrite"
import { executeScan } from "./scan"
import { executeSearch } from "./search"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/**
 * An ast-grep that writes down its arguments and the config it was given, and finds nothing: node runs the file in the
 * working folder named by the first argument, so the stand-in needs no shell and works on Windows too.
 */
function recordingSg(): { readonly workdir: string; readonly sgPath: string; calls(): string[] } {
  const workdir = mkdtempSync(join(tmpdir(), "omo-sg-own-config-"))
  roots.push(workdir)
  const log = join(workdir, "calls.log")
  const sgPath = Bun.which("node")
  if (sgPath === null) throw new Error("node is not on PATH")
  writeFileSync(join(workdir, "sgconfig.yml"), "ruleDirs: [from-the-project]\n")
  for (const command of ["run", "scan"]) {
    writeFileSync(
      join(workdir, command),
      `const fs = require("node:fs")
const [flag, config] = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, "${command} " + flag + " " + fs.readFileSync(config, "utf8").trim() + "\\n")
`,
    )
  }
  return { workdir, sgPath, calls: () => readFileSync(log, "utf8").trim().split("\n") }
}

describe("the search tools in a folder with its own sgconfig.yml", () => {
  const input = { language: "javascript", paths: ["."] } as const
  const defaults = { strictness: "smart", apply: false, maxMatches: 10, timeoutMs: 10_000 } as const

  it("#given a search #when it runs #then ast-grep gets omo's config", async () => {
    const sg = recordingSg()
    await executeSearch({ ...input, pattern: "foo($A)", workdir: sg.workdir }, sg.sgPath)
    expect(sg.calls()).toEqual(["run --config ruleDirs: []"])
  })

  it("#given a rewrite #when it runs #then ast-grep gets omo's config", async () => {
    const sg = recordingSg()
    await executeRewrite(
      { ...input, pattern: "foo($A)", rewrite: "bar($A)", workdir: sg.workdir, ...defaults },
      sg.sgPath,
    )
    expect(sg.calls()).toEqual(["run --config ruleDirs: []"])
  })

  it("#given a scan #when it runs #then ast-grep gets omo's config", async () => {
    const sg = recordingSg()
    const inlineRules = "{id: x, language: JavaScript, rule: {pattern: foo($A)}}"
    await executeScan({ paths: ["."], inlineRules, workdir: sg.workdir }, sg.sgPath)
    expect(sg.calls()).toEqual(["scan --config ruleDirs: []"])
  })
})
