import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The skill runs this checker with `bash`; Windows runners resolve `bash` to WSL or nothing.
const describeUnix = process.platform === "win32" ? describe.skip : describe

const script = join(import.meta.dir, "check-no-excuse-rules.sh")
let workDir = ""

function check(name: string, source: string) {
  const file = join(workDir, name)
  writeFileSync(file, source)
  const result = spawnSync("bash", [script, file], {
    encoding: "utf8",
    timeout: 30_000,
  })
  return { status: result.status, stderr: result.stderr }
}

const decls = (count: number) => Array.from({ length: count }, (_, i) => `var item${i} = ${i}`).join("\n")
const licence = Array.from({ length: 12 }, () => "// Licensed under the Example License.").join("\n")

describeUnix("#given the Go no-excuse checker", () => {
  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "go-no-excuse-"))
  })

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true })
  })

  test("#when a block comment spans lines #then it terminates and counts only code", () => {
    const result = check("multiline.go", `package lib\n\n/*\nnotes\n*/\n${decls(249)}\n`)
    expect(result.status).toBe(0)
  })

  test("#when a string holds a comment opener #then the following lines still count", () => {
    const result = check("opener.go", `package lib\nconst x = "/*"\n${decls(249)}\n`)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[oversized-file]")
  })

  test("#when a main package file uses CRLF #then package main is recognized", () => {
    const result = check("crlf.go", 'package main\r\n\r\nfunc main() {\r\n\tfmt.Println("ok")\r\n}\r\n')
    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
  })

  test("#when package main follows a long licence header #then package main is recognized", () => {
    const result = check("header.go", `${licence}\npackage main\n\nfunc main() {\n\tpanic("boom")\n}\n`)
    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
  })

  test("#when a library follows a long licence header #then violations are reported", () => {
    const result = check("lib.go", `${licence}\npackage lib\n\nfunc f() {\n\tpanic("boom")\n}\n`)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[panic-in-lib]")
  })

  test("#when an oversized file carries the documented SIZE_OK form #then it passes", () => {
    const result = check("sized.go", `// allow: SIZE_OK \u2014 generated state table\npackage lib\n${decls(251)}\n`)
    expect(result.status).toBe(0)
  })

  test.each([
    ["a block comment between package and name", "package/*license*/main"],
    ["a semicolon after the package clause", "package main;"],
    ["a byte order mark", "\uFEFFpackage main"],
  ])("#when package main carries %s #then package main is recognized", (_label, clause) => {
    const result = check("clause.go", `${clause}\n\nfunc main() {\n\tpanic("boom")\n}\n`)
    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
  })

  test("#when SIZE_OK sits inside a string #then it does not exempt the file", () => {
    const result = check("in-string.go", `package lib\nconst note = "SIZE_OK: not a marker"\n${decls(250)}\n`)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[oversized-file]")
  })

  test("#when SIZE_OK sits in a block comment #then it exempts the file", () => {
    const result = check("block-marker.go", `/* SIZE_OK: generated state table */\npackage lib\n${decls(251)}\n`)
    expect(result.status).toBe(0)
  })
})
