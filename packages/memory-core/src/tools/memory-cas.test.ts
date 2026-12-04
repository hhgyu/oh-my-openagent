import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { runMemoryTool, type MemoryToolLock } from "./memory"
import { runMemoryApplyPatch } from "./memory-apply-patch"
import { author, createPatchFixtureHarness, rejected } from "./memory-apply-patch.test-support"

const { fixture, cleanup } = createPatchFixtureHarness()
afterEach(cleanup)

test.each(["apply_patch", "memory_apply_patch", "str_replace", "update_description", "rename", "delete"] as const)(
  "#given two writers observed a note #when a %s edit starts after the competing commit #then it leaves the newer state untouched",
  async (command) => {
    const note = "---\ndescription: Seed\n---\noriginal\n"
    const { repo, dir } = await fixture({ "one.md": note, "notes/two.md": note })
    const second = join(dir, "notes", "two.md")
    const observed = createHash("sha256")
      .update(await readFile(second))
      .digest("hex")
    let winnerSha: string | undefined
    const lock: MemoryToolLock = async (_domain, operation) => {
      const winner = await runMemoryTool({
        repo,
        lock: (_domain, apply) => apply(),
        params: {
          command: "insert",
          file_path: "notes/two.md",
          insert_line: 1,
          insert_text: "concurrent",
          author,
          reason: "winner",
        },
      })
      winnerSha = winner.commit?.sha
      return operation()
    }
    const input = [
      "*** Begin Patch",
      ...["one.md", "notes/two.md"].flatMap((file) => [`*** Update File: ${file}`, "@@", "-original", "+patched"]),
      "*** End Patch",
    ].join("\n")
    const options = { repo, lock, expectedVersions: new Map([[second, observed]]) }
    const error = await rejected(
      command === "memory_apply_patch"
        ? runMemoryApplyPatch({ ...options, params: { author, reason: "patch", input } })
        : runMemoryTool({
            ...options,
            params: {
              command,
              author,
              reason: "edit",
              file_path: command === "delete" ? "notes" : "notes/two.md",
              old_path: "notes/two.md",
              new_path: "moved.md",
              old_string: "original",
              new_string: "patched",
              description: "Revised",
              input,
            },
          }),
    )

    expect(error).toMatchObject({ name: "MemoryStaleReadError", filePath: second, expected: observed })
    expect(await repo.head()).toBe(winnerSha ?? "missing winner commit")
    expect(await repo.status()).toBe("")
    expect(await readFile(join(dir, "one.md"), "utf8")).toBe(note)
    expect(await readFile(second, "utf8")).toContain("concurrent\noriginal")
  },
)
