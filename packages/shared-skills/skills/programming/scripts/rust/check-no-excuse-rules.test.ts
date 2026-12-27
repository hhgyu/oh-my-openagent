import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The skill runs this checker with `bash`; Windows runners resolve `bash` to WSL or nothing.
const describeUnix = process.platform === "win32" ? describe.skip : describe

const script = join(import.meta.dir, "check-no-excuse-rules.sh")
let workDir = ""

function check(name: string, source: string) {
  const file = join(workDir, "src", name)
  writeFileSync(file, source)
  const result = spawnSync("bash", [script, file], {
    encoding: "utf8",
    timeout: 30_000,
  })
  return { status: result.status, stderr: result.stderr }
}

const items = (count: number) => Array.from({ length: count }, () => "pub fn item() {}").join("\n")

describeUnix("#given the Rust no-excuse checker", () => {
  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "rust-no-excuse-"))
    mkdirSync(join(workDir, "src"))
  })

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true })
  })

  test("#when a file follows every rule #then it exits 0", () => {
    const result = check("clean.rs", "pub fn port(raw: &str) -> Option<u16> {\n    raw.parse().ok()\n}\n")
    expect(result.status).toBe(0)
  })

  test("#when unwrap is used outside tests #then it reports the unwrap rule", () => {
    const result = check("unwrap.rs", "pub fn first(v: &[u8]) -> u8 {\n    *v.first().unwrap()\n}\n")
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[unwrap]")
  })

  test("#when an invariant expect carries #[expect(clippy::expect_used, reason)] #then it passes", () => {
    const result = check(
      "invariant.rs",
      'pub fn re() -> regex::Regex {\n    #[expect(clippy::expect_used, reason = "literal pattern")]\n    regex::Regex::new("a+").expect("valid literal")\n}\n',
    )
    expect(result.status).toBe(0)
  })

  test("#when a lint is silenced with #[allow] #then it reports the allow-attribute rule", () => {
    const result = check("allow.rs", "#[allow(clippy::too_many_lines)]\npub fn big() {}\n")
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[allow-attribute]")
  })

  test("#when #[expect] has no reason #then it reports the expect-without-reason rule", () => {
    const result = check("noreason.rs", "#[expect(clippy::too_many_lines)]\npub fn big() {}\n")
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[expect-without-reason]")
  })

  test("#when a fallible call is discarded with let _ #then it reports the discarded-result rule", () => {
    const result = check("discard.rs", 'pub fn cleanup() {\n    let _ = std::fs::remove_file("x");\n}\n')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[discarded-result]")
  })

  test("#when a blocking std call runs inside an async fn #then it reports blocking-in-async", () => {
    const result = check(
      "blocking.rs",
      "pub async fn wait(\n    ms: u64,\n) {\n    std::thread::sleep(std::time::Duration::from_millis(ms));\n}\n",
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[blocking-in-async]")
  })

  test("#when the same blocking call runs in a sync fn after an async fn #then it passes", () => {
    const result = check(
      "sync-after-async.rs",
      "pub async fn ready() {}\n\npub fn wait(ms: u64) {\n    std::thread::sleep(std::time::Duration::from_millis(ms));\n}\n",
    )
    expect(result.status).toBe(0)
  })

  test("#when pure Rust LOC exceeds 250 without a marker #then it reports oversized-file", () => {
    const result = check("oversized.rs", `${Array.from({ length: 251 }, () => "pub fn item() {}").join("\n")}\n`)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[oversized-file]")
  })

  test("#when a 251-pure-LOC file has a first-line SIZE_OK reason #then it passes", () => {
    const result = check("sized.rs", `// SIZE_OK: generated state table\n${items(251)}\n`)
    expect(result.status).toBe(0)
  })

  test("#when the SIZE_OK marker uses the documented dash form #then it passes", () => {
    const result = check("sized-dash.rs", `// allow: SIZE_OK \u2014 generated state table\n${items(251)}\n`)
    expect(result.status).toBe(0)
  })

  test("#when code follows a block comment close #then those lines count", () => {
    const result = check(
      "after-close.rs",
      `${"/* a */ pub fn item() {}\n".repeat(200)}${"/*\n*/ pub fn item() {}\n".repeat(51)}`,
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[oversized-file]")
  })

  test("#when block comments nest #then the outer comment is not counted", () => {
    const result = check("nested.rs", `/*\n/* inner */\n${items(251)}\n*/\npub fn real() {}\n`)
    expect(result.status).toBe(0)
  })

  test("#when string literals hold comment openers #then the following lines still count", () => {
    const openers = 'pub const A: &str = "/*";\npub const B: &str = r#"" /*"#;\npub const C: char = \'"\';\n'
    const result = check("openers.rs", `${openers}${items(249)}\n`)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[oversized-file]")
  })

  test("#when SIZE_OK sits inside a string #then it does not exempt the file", () => {
    const result = check("in-string.rs", `pub const NOTE: &str = "SIZE_OK: not a marker";\n${items(250)}\n`)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[oversized-file]")
  })

  test("#when SIZE_OK sits in a block comment #then it exempts the file", () => {
    const result = check("block-marker.rs", `/* SIZE_OK: generated state table */\n${items(251)}\n`)
    expect(result.status).toBe(0)
  })
})
