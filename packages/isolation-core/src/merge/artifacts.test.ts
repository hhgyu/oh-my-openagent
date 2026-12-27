import { expect, test } from "bun:test"
import { link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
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

test("the next capture removes the temporary files of dead writers only", async () => {
  // given
  const writer = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" })
  await writer.exited
  const artifactsDir = await mkdtemp(join(tmpdir(), "omo-artifacts-"))
  try {
    const dir = join(artifactsDir, "isolation", "st_1")
    await mkdir(join(dir, "nested"), { recursive: true })
    const uuid = "0b6f7c1e-9a52-4f3e-8d21-5c4b7a9e1f00"
    const left = `${writer.pid}.${uuid}.tmp`
    const inProgress = `root.patch.${process.pid}.${uuid}.tmp`
    await writeFile(join(dir, inProgress), "half")
    await writeFile(join(dir, `root.patch.${left}`), "half")
    await writeFile(join(dir, "nested", `gone.patch.${left}`), "half")

    // when
    await writeArtifacts(delta("whole\n"), { id: "st_1", artifactsDir })

    // then
    const names = await readdir(dir, { recursive: true })
    expect(names.filter((name) => name.endsWith(".tmp"))).toEqual([inProgress])
  } finally {
    await rm(artifactsDir, { recursive: true, force: true })
  }
})
