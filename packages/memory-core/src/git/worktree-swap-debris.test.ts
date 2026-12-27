import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as crypto from "node:crypto"
import { createHash, randomUUID } from "node:crypto"
import * as fsPromises from "node:fs/promises"
import { mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { applyFactsRecovery } from "../facts/recovery"
import { planFactsMutation } from "../facts/mutation-plan"
import { getProcessStartIdentity } from "../locks/process-identity"
import { landsIn } from "../fs/spy-scope.test-support"
import { buildDefaultSeedFiles } from "../seeds"
import { DirtyRepoError, isGitBusyError } from "./errors"
import { GitMemoryRepo } from "./repo"
import { assertNoLiveWorktreeSwap, keepBesideNote, settleStrandedWorktreeSwaps } from "./worktree-swap-debris"

const AUTHOR = { agentId: "swap-debris", authorName: "Swap Debris" }
const NOTE = "notes/swap.md"
const CONTENT = "---\ndescription: Swap note\n---\n\ncommitted line\n"
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "swap-debris-"))
  tempDirs.push(dir)
  const repo = new GitMemoryRepo({ dir, agentId: AUTHOR.agentId })
  await repo.init({ seedFiles: buildDefaultSeedFiles() })
  await mkdir(join(dir, "notes"), { recursive: true })
  await writeFile(join(dir, NOTE), CONTENT)
  await repo.commitWrite([NOTE], "add swap note", AUTHOR)
  return { dir, repo }
}

function git(dir: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
  if (result.status !== 0) throw new Error(result.stderr)
}

function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid
}

function swapName(dir: string, path: string, kind: "moved-" | "reserved-" | "", pid: number, stamp?: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1)
  const owner = stamp === undefined ? String(pid) : `${pid}.${stamp}`
  return join(dir, dirname(path), `.${name}.omo-${kind}${owner}-${randomUUID()}`)
}

function stampOf(identity: string): string {
  const hex = (value: string) => createHash("sha256").update(value).digest("hex")
  return `${hex(identity.slice(0, identity.indexOf(":"))).slice(0, 4)}${hex(identity).slice(0, 12)}`
}

/** A writer that died with its reservation in place: the note moved aside, the reservation at its path. */
async function strandReservation(dir: string): Promise<{ readonly moved: string; readonly target: string }> {
  const moved = swapName(dir, NOTE, "moved-", deadPid())
  const target = join(dir, NOTE)
  await rename(target, moved)
  await mkdir(target)
  await writeFile(join(target, ".omo-reservation"), randomUUID())
  return { moved, target }
}

async function preserved(dir: string): Promise<string[]> {
  const root = join(dir, ".git", "omo-swap-recovered")
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile() && entry.name !== ".omo-reservation")
  return (await Promise.all(files.map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")))).sort()
}

describe("stranded worktree swaps", () => {
  test("#given a dead writer's moved note #when the next write checks the repository #then the note is back byte for byte", async () => {
    // given
    const { dir, repo } = await fixture()
    await rename(join(dir, NOTE), swapName(dir, NOTE, "moved-", deadPid()))

    // when
    await repo.cleanCheck()

    // then
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(CONTENT)
    expect(await repo.status()).toBe("")
  })

  test("#given a moved copy holding bytes nothing else has #when settled #then it stays in place and the write is refused with its path", async () => {
    // given
    const { dir, repo } = await fixture()
    const moved = swapName(dir, NOTE, "moved-", deadPid())
    await writeFile(moved, "older bytes git never saw\n")

    // when
    const refusal = repo.cleanCheck()

    // then
    await expect(refusal).rejects.toThrow(basename(moved))
    expect(await readFile(moved, "utf8")).toBe("older bytes git never saw\n")
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(CONTENT)
  })

  test.each(["target", "index", "HEAD"])(
    "#given a moved copy whose bytes the %s also holds #when settled #then it leaves the worktree",
    async (holder) => {
      // given
      const { dir, repo } = await fixture()
      const copy = holder === "HEAD" ? CONTENT : "bytes held once more\n"
      await writeFile(join(dir, NOTE), copy)
      if (holder === "index") git(dir, "add", NOTE)
      if (holder !== "target") await writeFile(join(dir, NOTE), "newer\n")
      const moved = swapName(dir, NOTE, "moved-", deadPid())
      await writeFile(moved, copy)

      // when
      const settled = await settleStrandedWorktreeSwaps(repo, await repo.status())

      // then
      expect(settled).toBe(true)
      expect(await preserved(dir)).toEqual([copy])
      expect(await repo.status()).not.toContain(basename(moved))
    },
  )

  test("#given a deletion interrupted with its reservation, claim and temporary #when the memory tool commits #then the write lands", async () => {
    // given
    const { dir, repo } = await fixture()
    const pid = deadPid()
    await rename(join(dir, NOTE), swapName(dir, NOTE, "moved-", pid))
    await mkdir(join(dir, NOTE))
    await writeFile(join(dir, NOTE, ".omo-reservation"), randomUUID())
    const claim = swapName(dir, NOTE, "reserved-", pid)
    await mkdir(claim)
    await writeFile(join(claim, ".omo-reservation"), randomUUID())
    await writeFile(swapName(dir, NOTE, "", pid), "half written")
    await writeFile(join(dir, "notes/next.md"), CONTENT)

    // when
    await repo.commitWrite(["notes/next.md"], "add next note", AUTHOR)

    // then
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(CONTENT)
    expect(await repo.status()).toBe("")
    expect(await preserved(dir)).toEqual(["half written"])
  })

  test("#given a foreign file claimed from the target path #when settled #then it returns to the target and the older copy is preserved", async () => {
    // given
    const { dir, repo } = await fixture()
    const pid = deadPid()
    await rename(join(dir, NOTE), swapName(dir, NOTE, "moved-", pid))
    await writeFile(swapName(dir, NOTE, "reserved-", pid), "someone else's newer note\n")

    // when
    await expect(repo.cleanCheck()).rejects.toThrow(DirtyRepoError)

    // then
    expect(await readFile(join(dir, NOTE), "utf8")).toBe("someone else's newer note\n")
    expect(await preserved(dir)).toEqual([CONTENT])
  })

  test("#given a swap whose writer is still alive #when a write checks the repository #then nothing is touched", async () => {
    // given
    const { dir, repo } = await fixture()
    const moved = swapName(dir, NOTE, "moved-", process.pid)
    await rename(join(dir, NOTE), moved)

    // when
    await expect(repo.cleanCheck()).rejects.toThrow(DirtyRepoError)

    // then
    expect(await readFile(moved, "utf8")).toBe(CONTENT)
  })

  test("#given the reservation is held by another process once #when facts recovery resumes #then the plan stays pending and the next try applies it", async () => {
    // given
    const { dir, repo } = await fixture()
    const batch = {
      batchId: "22222222-2222-4222-8222-222222222222",
      records: [{ scope: "project" as const, text: "Uses Bun.", date: "2026-08-10" }],
    }
    const recovery = await planFactsMutation(repo, batch, undefined)
    const { target } = await strandReservation(dir)
    const original = fsPromises.rename
    const held = spyOn(fsPromises, "rename").mockImplementation(async (from, to) => {
      if (landsIn(target, from)) throw Object.assign(new Error("held"), { code: "EBUSY" })
      return original(from, to)
    })

    // when
    let refusal: unknown
    try {
      await applyFactsRecovery(repo, recovery, 1, AUTHOR)
    } catch (error) {
      refusal = error
    } finally {
      held.mockRestore()
    }

    // then
    expect(isGitBusyError(refusal)).toBe(true)
    expect((await applyFactsRecovery(repo, recovery, 1, AUTHOR)).outcome).toBe("committed")
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(CONTENT)
  })

  test("#given facts recovery interrupted between the swap rename and the publish #when it resumes #then it commits", async () => {
    // given
    const { dir, repo } = await fixture()
    const batch = {
      batchId: "11111111-1111-4111-8111-111111111111",
      records: [{ scope: "project" as const, text: "Uses Bun.", date: "2026-08-10" }],
    }
    const recovery = await planFactsMutation(repo, batch, undefined)
    const path = recovery.paths[0]?.path ?? ""
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(swapName(dir, path, "", deadPid()), "half written")

    // when
    const result = await applyFactsRecovery(repo, recovery, 1, AUTHOR)

    // then
    expect(result.outcome).toBe("committed")
    expect(await repo.status()).toBe("")
  })

  test("#given a user's file that replaces the reservation after it was checked #when settled #then the file stays where it is", async () => {
    // given
    const { dir, repo } = await fixture()
    const { moved, target } = await strandReservation(dir)
    const beforeRemoveReservation = async () => {
      await rm(target, { recursive: true })
      await writeFile(target, "typed in an editor\n")
    }

    // when
    const settled = await settleStrandedWorktreeSwaps(repo, await repo.status(), { beforeRemoveReservation })

    // then
    expect(settled).toBe(false)
    expect(await readFile(target, "utf8")).toBe("typed in an editor\n")
    expect(await readFile(moved, "utf8")).toBe(CONTENT)
  })

  test("#given a user's folder that replaces the reservation after it was checked #when settled #then the folder stays where it is", async () => {
    // given
    const { dir, repo } = await fixture()
    const { moved, target } = await strandReservation(dir)
    const beforeRemoveReservation = async () => {
      await rm(target, { recursive: true })
      await mkdir(target)
      await writeFile(join(target, "mine.md"), "user note\n")
    }

    // when
    const settled = await settleStrandedWorktreeSwaps(repo, await repo.status(), { beforeRemoveReservation })

    // then
    expect(settled).toBe(false)
    expect(await readFile(join(target, "mine.md"), "utf8")).toBe("user note\n")
    expect(await readFile(moved, "utf8")).toBe(CONTENT)
  })

  test("#given a user's folder with content at the target #when settled #then nothing is moved", async () => {
    // given
    const { dir, repo } = await fixture()
    const moved = swapName(dir, NOTE, "moved-", deadPid())
    await rename(join(dir, NOTE), moved)
    await mkdir(join(dir, NOTE))
    await writeFile(join(dir, NOTE, "mine.md"), "user note\n")

    // when
    const settled = await settleStrandedWorktreeSwaps(repo, await repo.status())

    // then
    expect(settled).toBe(false)
    expect(await readFile(join(dir, NOTE, "mine.md"), "utf8")).toBe("user note\n")
    expect(await readFile(moved, "utf8")).toBe(CONTENT)
  })

  test("#given a swap name whose pid now belongs to another process #when settled #then the note is restored", async () => {
    // given
    const { dir, repo } = await fixture()
    const identity = (await getProcessStartIdentity(process.pid)) ?? ""
    const earlier = stampOf(`${identity.slice(0, identity.indexOf(":"))}:earlier`)
    await rename(join(dir, NOTE), swapName(dir, NOTE, "moved-", process.pid, earlier))

    // when
    await repo.cleanCheck()

    // then
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(CONTENT)
    expect(await repo.status()).toBe("")
  })

  test("#given a swap name whose writer is still the process holding its pid #when settled #then it is left alone", async () => {
    // given
    const { dir, repo } = await fixture()
    const identity = (await getProcessStartIdentity(process.pid)) ?? ""
    const moved = swapName(dir, NOTE, "moved-", process.pid, stampOf(identity))
    await rename(join(dir, NOTE), moved)

    // when
    const settled = await settleStrandedWorktreeSwaps(repo, await repo.status())

    // then
    expect(settled).toBe(false)
    expect(await readFile(moved, "utf8")).toBe(CONTENT)
  })

  test("#given a user file takes the marker's name after inspection #when the reservation is swept #then it is left in place", async () => {
    // given
    const { dir, repo } = await fixture()
    const { moved, target } = await strandReservation(dir)
    const marker = join(target, ".omo-reservation")

    // when
    const settled = await settleStrandedWorktreeSwaps(repo, await repo.status(), {
      beforeRemoveReservation: () => writeFile(marker, "user text"),
    })

    // then
    expect(settled).toBe(false)
    expect(await readFile(marker, "utf8")).toBe("user text")
    expect(await readdir(target)).toEqual([".omo-reservation"])
    expect(await readFile(moved, "utf8")).toBe(CONTENT)
  })

  test("#given a reservation filled and its name taken while it is retired #when settled #then both are kept and the folder is named", async () => {
    // given
    const { dir, repo } = await fixture()
    const { target } = await strandReservation(dir)
    let claimed = ""
    const afterClaimReservation = async (folder: string) => {
      claimed = folder
      await writeFile(join(folder, "mine.md"), "user note\n")
      await writeFile(target, "typed in an editor\n")
    }

    // when
    const settling = settleStrandedWorktreeSwaps(repo, await repo.status(), { afterClaimReservation })

    // then
    await expect(settling).rejects.toThrow("omo-swap-recovered")
    expect(await readFile(join(claimed, "mine.md"), "utf8")).toBe("user note\n")
    expect(await readFile(target, "utf8")).toBe("typed in an editor\n")
  })

  // Windows cannot hold these names, so the listing git prints for them is given as it is.
  test.each([
    ["a double quote", 'notes/.say \\"hi\\".md', 'notes/.say "hi".md'],
    ["a backslash", "notes/.back\\\\slash.md", "notes/.back\\slash.md"],
    ["an arrow", "notes/.a -> b.md", "notes/.a -> b.md"],
    ["a tab", "notes/.a\\tb.md", "notes/.a\tb.md"],
  ])(
    "#given a live swap of a name holding %s #when the listing is read #then its path is named",
    async (_, quoted, name) => {
      // given
      const suffix = `.omo-moved-${process.pid}-${randomUUID()}`

      // when
      const checking = assertNoLiveWorktreeSwap(`?? "${quoted}${suffix}"\n`)

      // then
      await expect(checking).rejects.toThrow(`${name}${suffix}`)
    },
  )

  test("#given a symlink under a swap name #when settled #then it is left alone", async () => {
    // given
    const { dir, repo } = await fixture()
    const moved = swapName(dir, NOTE, "moved-", deadPid())
    await symlink(join(dir, NOTE), moved, "file")

    // when
    const settled = await settleStrandedWorktreeSwaps(repo, await repo.status())

    // then
    expect(settled).toBe(false)
    expect(await readlink(moved)).toBe(join(dir, NOTE))
    expect(await preserved(dir).catch(() => [])).toEqual([])
  })

  test("#given a symlink at the note's path #when settled #then the moved copy stays beside it", async () => {
    // given
    const { dir, repo } = await fixture()
    const moved = swapName(dir, NOTE, "moved-", deadPid())
    await rename(join(dir, NOTE), moved)
    await symlink(moved, join(dir, NOTE), "file")

    // when
    const settled = await settleStrandedWorktreeSwaps(repo, await repo.status())

    // then
    expect(settled).toBe(false)
    expect(await readFile(moved, "utf8")).toBe(CONTENT)
    expect(await readlink(join(dir, NOTE))).toBe(moved)
  })

  test("#given a kept save #when the user adds notes with similar names #then only the exact kept name is ignored", async () => {
    // given
    const { dir, repo } = await fixture()
    const source = join(dir, "notes/source.md")
    await writeFile(source, "displaced\n")
    const kept = basename(await keepBesideNote(dir, source, NOTE))

    // when
    await writeFile(join(dir, "notes/note.omo-recovered-draft.md"), "mine\n")
    await writeFile(join(dir, "notes", `${kept}.md`), "mine\n")
    const status = await repo.status()

    // then
    expect(status.trim().split("\n").sort()).toEqual(
      ["?? notes/note.omo-recovered-draft.md", `?? notes/${kept}.md`].sort(),
    )
  })

  test("#given a kept save beside a note with glob characters #when the user copies it elsewhere #then only the kept file is ignored", async () => {
    // given
    const { dir, repo } = await fixture()
    const note = "notes/[초안] 회의 note.md"
    const source = join(dir, "notes/source.md")
    await writeFile(source, "displaced\n")

    // when
    const kept = basename(await keepBesideNote(dir, source, note))
    await mkdir(join(dir, "other"), { recursive: true })
    await writeFile(join(dir, "other", kept), "copied\n")
    const status = spawnSync("git", ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"], {
      cwd: dir,
      encoding: "utf8",
    }).stdout

    // then
    expect(await readFile(join(dir, "notes", kept), "utf8")).toBe("displaced\n")
    expect(status.trim().split("\n")).toEqual([`?? "other/${kept}"`])
    expect(await repo.status()).not.toContain("notes/")
  })

  test("#given a kept name already ignored #when the same file is kept again #then its line is not added twice", async () => {
    // given
    const { dir } = await fixture()
    const source = join(dir, "notes/source.md")
    const fixed = spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000000")

    // when
    try {
      for (const text of ["first\n", "second\n"]) {
        await writeFile(source, text)
        await keepBesideNote(dir, source, NOTE)
      }
    } finally {
      fixed.mockRestore()
    }

    // then
    const lines = (await readFile(join(dir, ".git", "info", "exclude"), "utf8")).split("\n")
    expect(lines.filter((line) => line.includes("omo-recovered"))).toEqual([
      "/notes/swap.md.omo-recovered-00000000-0000-4000-8000-000000000000",
    ])
  })
})
