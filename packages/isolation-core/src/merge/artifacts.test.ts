import { expect, test } from "bun:test"
import { link, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeArtifacts } from "./shared"

const delta = (rootPatch: string) => ({ rootPatch, nestedPatches: [], uncapturedRepos: [] })

test("a second capture replaces the patch file instead of truncating the first one in place", async () => {
  // given
  const artifactsDir = await mkdtemp(join(tmpdir(), "omo-artifacts-"))
  try {
    const first = await writeArtifacts(delta("first capture\n"), { id: "st_1", artifactsDir })
    const kept = join(artifactsDir, "kept.patch")
    await link(first.patch_path, kept)

    // when
    const second = await writeArtifacts(delta("second\n"), { id: "st_1", artifactsDir })

    // then
    expect(await readFile(second.patch_path, "utf8")).toBe("second\n")
    expect(await readFile(kept, "utf8")).toBe("first capture\n")
  } finally {
    await rm(artifactsDir, { recursive: true, force: true })
  }
})
