import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFile, symlink } from "node:fs/promises"
import { join } from "node:path"
import { runMemoryTool, type MemoryToolLock } from "./memory"
import { runMemoryApplyPatch } from "./memory-apply-patch"
import { author, createPatchFixtureHarness, rejected } from "./memory-apply-patch.test-support"
import { createMemoryReadObservations } from "./read-observations"

const { fixture, cleanup } = createPatchFixtureHarness()
afterEach(cleanup)

test("#given a read is evicted #when its result arrives late #then both the note and its observed alias require a fresh read", async () => {
  const note = "---\ndescription: Seed\n---\noriginal\n"
  const { repo, dir } = await fixture({ "note.md": note, "other.md": note })
  const canonical = join(dir, "note.md")
  const alias = join(dir, "alias.md")
  await symlink("note.md", alias, "file")
  const head = await repo.commitWrite(["alias.md"], "track alias", author)
  const reads = createMemoryReadObservations(dir)
  await reads.start("alias", alias)
  await reads.finish("alias", true)

  await reads.start("slow", canonical)
  for (let i = 0; i < 256; i++) await reads.start(`pending-${i}`, join(dir, "other.md"))
  await reads.finish("slow", true)

  for (const file_path of [canonical, alias]) {
    const error = await rejected(
      runMemoryTool({
        repo,
        lock: (_domain, operation) => operation(),
        ...reads.snapshot(),
        params: {
          command: "str_replace",
          reason: "edit after late read",
          file_path,
          old_string: "original",
          new_string: "changed",
          author,
        },
      }),
    )
    expect(error).toMatchObject({ name: "MemoryStaleReadError", filePath: file_path, expected: "changed during read" })
  }
  expect(await repo.head()).toBe(head.sha)
  expect(await repo.status()).toBe("")
  expect(await readFile(canonical, "utf8")).toBe(note)
})

test.each([
  "apply_patch",
  "memory_apply_patch",
  "str_replace",
  "insert",
  "update_description",
  "rename",
  "delete",
] as const)(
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
              insert_line: 1,
              insert_text: "patched",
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

test.each(["apply_patch", "memory_apply_patch"] as const)(
  "#given prior reads #when %s rejects an invalid path #then it reports the same field as a blind write",
  async (command) => {
    const { repo, dir } = await fixture({ "one.md": "---\ndescription: Note\n---\noriginal\n" })
    const input = "*** Begin Patch\n*** Update File: ../outside.md\n@@\n-original\n+revised\n*** End Patch"
    const lock: MemoryToolLock = (_domain, operation) => operation()
    const path = join(dir, "one.md")
    const versions = new Map([
      [
        path,
        createHash("sha256")
          .update(await readFile(path))
          .digest("hex"),
      ],
    ])
    const run = (expectedVersions?: ReadonlyMap<string, string>) => {
      const options = { repo, lock, expectedVersions }
      const params = { author, reason: "patch", input }
      return command === "memory_apply_patch"
        ? runMemoryApplyPatch({ ...options, params })
        : runMemoryTool({ ...options, params: { ...params, command } })
    }

    const observedError = await rejected(run(versions))
    const blindError = await rejected(run())
    expect(observedError).toMatchObject({ message: expect.stringContaining("Update File path") })
    expect(observedError).toHaveProperty("message", blindError.message)
    expect(await repo.status()).toBe("")
  },
)
