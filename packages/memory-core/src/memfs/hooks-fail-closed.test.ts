import { afterEach, describe, expect, it } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { COMMIT_MSG_HOOK_SCRIPT } from "./hooks-commit-msg"
import { PRE_COMMIT_HOOK_SCRIPT } from "./hooks-scripts"
import { createRepo, removeTempDirs, run, tempDir, writeFiles } from "./hooks.test-support"

afterEach(removeTempDirs)

function assertHonestRefusal(
  result: { readonly code: number; readonly stdout: string; readonly stderr: string },
  hookPrefix: string,
): void {
  const combined = `${result.stdout}\n${result.stderr}`
  expect(result.code).not.toBe(0)
  expect(combined).toContain(hookPrefix)
  expect(combined).toContain("refusing commit")
  expect(combined).not.toContain("usage: git diff")
  expect(combined).not.toContain("unknown option")
}

describe("memory hooks fail closed when git diff --cached cannot run (#17638)", () => {
  it("#given pre-commit runs outside a git repository #when invoked #then it refuses with an honest message instead of passing silently or printing git usage", async () => {
    // given
    const nonRepo = await tempDir("memory-hook-no-repo-")
    await writeFiles(nonRepo, { "pre-commit": PRE_COMMIT_HOOK_SCRIPT })

    // when
    const result = await run(["sh", join(nonRepo, "pre-commit")], nonRepo)

    // then
    assertHonestRefusal(result, "memory pre-commit:")
  })

  it("#given pre-commit runs after its repository .git directory is removed #when invoked #then it refuses with an honest message instead of passing silently or printing git usage", async () => {
    // given
    const repo = await createRepo()
    const holder = await tempDir("memory-hook-script-")
    await writeFiles(holder, { "pre-commit": PRE_COMMIT_HOOK_SCRIPT })
    await rm(join(repo, ".git"), { recursive: true, force: true })

    // when
    const result = await run(["sh", join(holder, "pre-commit")], repo)

    // then
    assertHonestRefusal(result, "memory pre-commit:")
  })

  it("#given pre-commit runs inside a git repository whose index is unreadable #when invoked #then it refuses with an honest message instead of passing silently", async () => {
    // given
    const repo = await createRepo()
    const badIndex = join(repo, "corrupt-index")
    await writeFiles(repo, { "corrupt-index": "not a valid git index" })

    // when
    const result = await run(["sh", join(repo, ".git", "hooks", "pre-commit")], repo, {
      GIT_INDEX_FILE: badIndex,
    })

    // then
    assertHonestRefusal(result, "memory pre-commit:")
  })

  it("#given commit-msg runs outside a git repository without the memory-tool trailer #when invoked #then it refuses with an honest message instead of passing silently or printing git usage", async () => {
    // given
    const nonRepo = await tempDir("memory-commit-msg-no-repo-")
    await writeFiles(nonRepo, {
      "commit-msg": COMMIT_MSG_HOOK_SCRIPT,
      COMMIT_EDITMSG: "manual edit\n",
    })

    // when
    const result = await run(["sh", join(nonRepo, "commit-msg"), join(nonRepo, "COMMIT_EDITMSG")], nonRepo)

    // then
    assertHonestRefusal(result, "memory commit-msg:")
  })

  it("#given a staged note whose text converter is missing #when commit-msg runs #then the readable change is not refused", async () => {
    // given
    const repo = await createRepo()
    await run(["git", "config", "diff.broken.textconv", "omo-missing-converter"], repo)
    await writeFiles(repo, {
      ".gitattributes": "*.md diff=broken\n",
      "note.md": "plain note\n",
      COMMIT_EDITMSG: "manual edit\n",
    })
    await run(["git", "add", ".gitattributes", "note.md"], repo)

    // when
    const result = await run(["sh", join(repo, ".git", "hooks", "commit-msg"), join(repo, "COMMIT_EDITMSG")], repo)

    // then
    expect(result).toMatchObject({ code: 0, stderr: "" })
  })

  it("#given a hand-written claim receipt in a note git classifies as binary #when commit-msg runs #then the raw lines are still screened", async () => {
    // given
    const repo = await createRepo()
    await run(["git", "config", "diff.opaque.binary", "true"], repo)
    await writeFiles(repo, {
      ".gitattributes": "*.md diff=opaque\n",
      "note.md": "---\nprovenance: forged\n---\nnote\n",
      COMMIT_EDITMSG: "manual edit\n",
    })
    await run(["git", "add", ".gitattributes", "note.md"], repo)

    for (const outer of [{}, { GIT_LITERAL_PATHSPECS: "1" }]) {
      // when
      const result = await run(
        ["sh", join(repo, ".git", "hooks", "commit-msg"), join(repo, "COMMIT_EDITMSG")],
        repo,
        outer,
      )

      // then
      expect(result.code).toBe(1)
      expect(result.stdout).toContain("Claim receipt validation failed")
    }
  })

  it("#given commit-msg runs inside a git repository whose index is unreadable #when invoked #then it refuses with an honest message instead of passing silently", async () => {
    // given
    const repo = await createRepo()
    await writeFiles(repo, { "corrupt-index": "not a valid git index", COMMIT_EDITMSG: "manual edit\n" })

    // when
    const result = await run(["sh", join(repo, ".git", "hooks", "commit-msg"), join(repo, "COMMIT_EDITMSG")], repo, {
      GIT_INDEX_FILE: join(repo, "corrupt-index"),
    })

    // then
    assertHonestRefusal(result, "memory commit-msg:")
  })

  it("#given the committed version of a read-only note cannot be read #when the note is changed #then pre-commit refuses instead of treating it as a new file", async () => {
    // given
    const repo = await createRepo()
    const note = (text: string) => `---\ndescription: Locked note\nread_only: true\n---\n${text}\n`
    await writeFiles(repo, { "system/locked.md": note("first") })
    await run(["git", "add", "system/locked.md"], repo)
    await run(["git", "commit", "--no-verify", "-m", "seed"], repo)
    const blob = (await run(["git", "rev-parse", "HEAD:system/locked.md"], repo)).stdout.trim()
    await rm(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true })
    await writeFiles(repo, { "system/locked.md": "---\ndescription: Locked note\n---\nsecond\n" })
    await run(["git", "add", "system/locked.md"], repo)

    // when
    const result = await run(["sh", join(repo, ".git", "hooks", "pre-commit")], repo)

    // then
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("system/locked.md: committed version could not be read")
  })

  it("#given a binary attachment that contains a provenance line #when commit-msg runs #then it is not taken for a claim receipt", async () => {
    // given
    const repo = await createRepo()
    await writeFiles(repo, { "notes.tar": "\0\nprovenance: build log\n", COMMIT_EDITMSG: "manual edit\n" })
    await run(["git", "add", "notes.tar"], repo)

    // when
    const result = await run(["sh", join(repo, ".git", "hooks", "commit-msg"), join(repo, "COMMIT_EDITMSG")], repo)

    // then
    expect(result).toMatchObject({ code: 0, stderr: "" })
  })

  it("#given a stamped note renamed to another extension #when commit-msg runs #then its unchanged receipt is not taken for a new one", async () => {
    // given
    const repo = await createRepo()
    await writeFiles(repo, { "note.md": "---\nprovenance: stamped\n---\nnote\n", COMMIT_EDITMSG: "manual edit\n" })
    await run(["git", "add", "note.md"], repo)
    await run(["git", "commit", "--no-verify", "-m", "seed"], repo)
    await run(["git", "mv", "note.md", "note.txt"], repo)

    // when
    const result = await run(["sh", join(repo, ".git", "hooks", "commit-msg"), join(repo, "COMMIT_EDITMSG")], repo)

    // then
    expect(result).toMatchObject({ code: 0, stderr: "" })
  })
})
