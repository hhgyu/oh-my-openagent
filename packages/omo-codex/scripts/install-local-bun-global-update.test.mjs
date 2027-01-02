import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

test(
  "#given direct bun global lazycodex bin #when running update dry-run #then prints bun global update command",
  { skip: process.platform === "win32" },
  () => {
    // given
    const tempHome = mkdtempSync(join(tmpdir(), "lazycodex-bun-global-bin-"))
    const binDir = join(tempHome, ".bun", "bin")
    const binPath = join(binDir, "lazycodex-ai")
    mkdirSync(binDir, { recursive: true })

    try {
      // bun links a global bin to the package's own entry
      symlinkSync(fileURLToPath(new URL("./install-local.mjs", import.meta.url)), binPath)

      // when
      const output = execFileSync(process.execPath, [binPath, "--dry-run", "update"], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: tempHome,
          LAZYCODEX_CURRENT_VERSION: "1.0.0",
          LAZYCODEX_LATEST_VERSION: "1.0.1",
        },
      }).trim()

      // then
      assert.equal(
        output,
        "bun update -g lazycodex-ai@latest\nnpx --yes lazycodex-ai@latest install --no-tui --codex-autonomous",
      )
    } finally {
      rmSync(tempHome, { recursive: true, force: true })
    }
  },
)
