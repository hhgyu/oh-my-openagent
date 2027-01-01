import { onTestFinished } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** A temp dir removed when the calling test finishes; call it from a test or a beforeEach (#9766). */
export function testTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/**
 * A temp dir inside HOME that is also the working directory until the calling test finishes. A test that registers
 * the whole extension needs it: the startup config migration rewrites every `.omo/omo.jsonc` from process.cwd() up
 * and stops only at HOME. The checkout is outside the hermetic HOME, and so is os.tmpdir(), which on Windows lies
 * below the developer's profile, so from either one the walk reaches the developer's real file.
 */
export function testTempCwd(prefix: string): string {
  const home = process.env["HOME"]
  if (home === undefined) throw new Error("testTempCwd needs the hermetic HOME of the test preload")
  const previous = process.cwd()
  const dir = mkdtempSync(join(home, prefix))
  process.chdir(dir)
  onTestFinished(() => {
    // Leave it first: Windows refuses to remove the working directory.
    process.chdir(previous)
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}
