import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { resolve } from "node:path"

export const workflowBash =
  process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash"

export function caseTempEnv(tempDir: string) {
  // Git Bash shares the first process's /tmp mount across cases, even after its fixture is removed.
  return { TMPDIR: tempDir, TEMP: tempDir, TMP: process.env.OMO_TEST_OS_TMPDIR ?? tmpdir() }
}
