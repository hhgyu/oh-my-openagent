import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTree } from "../../../../test-support/remove-tree"
import { runMemoryRepoMaintenance } from "./repo-maintenance"
import { disableFixtureAutoMaintenance } from "./test-repo-config.test-support"

test("#given repeated fetches of rewritten memory history #when maintenance reaches 64 packs #then it folds them without losing accessible objects", async () => {
  const root = mkdtempSync(join(tmpdir(), "memory-transfer-packs-"))
  const source = join(root, "source")
  const target = join(root, "target")
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  try {
    for (const dir of [source, target]) {
      mkdirSync(dir)
      git(dir, "init", "-q")
      disableFixtureAutoMaintenance(dir)
      git(dir, "config", "core.hooksPath", join(root, "no-hooks"))
    }
    git(target, "config", "fetch.unpackLimit", "1")
    writeFileSync(join(source, "memory"), "stable memory content\n")
    git(source, "add", "memory")
    let firstCommit = ""
    for (let round = 1; round <= 64; round++) {
      git(
        source,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.org",
        "commit",
        ...(round === 1 ? [] : ["--amend"]),
        "--allow-empty",
        "-qm",
        `retention round ${round}`,
      )
      git(target, "fetch", "--no-tags", source, "+HEAD:refs/heads/sync")
      if (round === 1) firstCommit = git(target, "rev-parse", "sync").trim()
    }
    expect(git(target, "count-objects", "-v")).toMatch(/^packs: 64$/m)

    await runMemoryRepoMaintenance(async (args) => ({ stdout: git(target, ...args) }), {
      minLooseObjects: 2_000,
      timeoutMs: 60_000,
    })

    expect(git(target, "count-objects", "-v")).toMatch(/^packs: 1$/m)
    expect(git(target, "show", "sync:memory")).toBe("stable memory content\n")
    expect(git(target, "show", `${firstCommit}:memory`)).toBe("stable memory content\n")
  } finally {
    await removeTree(root)
  }
}, 60_000)
