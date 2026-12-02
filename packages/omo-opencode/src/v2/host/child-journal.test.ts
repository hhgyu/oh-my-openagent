import { afterEach, expect, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import {
  openChildJournal,
  probeJournalOwner,
  readStoredChildSessionIDs,
  readStoredLocatorGenerationFloor,
  type DurableChildJournal,
} from "./child-journal"
import type { ChildRecord } from "./session-backend"

function defined<T>(value: T): NonNullable<T> {
  if (value === undefined || value === null) throw new Error("Expected value to be defined")
  return value
}
const directories: string[] = [],
  opened: DurableChildJournal[] = []
afterEach(() => {
  for (const journal of opened.splice(0)) journal.close()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})
function path() {
  const dir = mkdtempSync(join(tmpdir(), "omo-child-journal-"))
  directories.push(dir)
  return join(dir, "state.sqlite")
}
async function open(file = path(), probeOwner?: typeof probeJournalOwner) {
  const journal = await openChildJournal({ path: file, probeOwner })
  opened.push(journal)
  return journal
}
function record(owner: string, key = "child"): ChildRecord {
  return {
    key,
    owner,
    revision: 0,
    locator: {
      format: 1,
      backendID: "host",
      location: "/project",
      hostVersion: "2.2.6",
      parentID: "parent" as never,
      sessionID: "child" as never,
      generation: 1,
    },
    phase: "creating",
    admission: "none",
    receipts: {},
  }
}

test("insert is exclusive across actual SQLite connections and never overwrites an existing key", async () => {
  const file = path(),
    a = await open(file),
    b = await open(file)
  await a.claim("child", a.owner, record(a.owner))
  await expect(b.claim("child", b.owner, record(b.owner))).rejects.toThrow("already exists")
  expect((await b.read("child"))?.owner).toBe(a.owner)
})

test("own turn descriptor survives actual SQLite close/reopen without losing reserved receipts", async () => {
  const file = path(),
    a = await open(file)
  const initial = {
    ...record(a.owner),
    turn: { nativeEpoch: 2, observationKey: "owned-turn:2", firstInputID: "msg_owned_turn" },
    receipts: { msg_reserved: "pending" as const },
  }
  await a.claim("child", a.owner, initial)
  a.close()
  const b = await open(file),
    row = await b.read("child")
  expect((row as typeof initial).turn).toEqual(initial.turn)
  expect(row?.receipts).toEqual(initial.receipts)
})

test("invalid own turn descriptors refuse before actual journal insertion", async () => {
  const a = await open()
  for (const turn of [
    { nativeEpoch: -1, observationKey: "bad" },
    { nativeEpoch: 1, observationKey: "" },
    { nativeEpoch: 1, observationKey: "key", unexpected: true },
    { nativeEpoch: 1, observationKey: "key", firstInputID: "" },
  ]) {
    await expect(a.claim("child", a.owner, { ...record(a.owner), turn })).rejects.toThrow("Invalid")
    expect(await a.read("child")).toBeUndefined()
  }
})
test("same-owner reload advances a durable fence and stale writes fail", async () => {
  const a = await open()
  const first = await a.claim("child", a.owner, record(a.owner))
  const next = await a.claim("child", a.owner)
  expect(next.revision).toBe(1)
  await expect(a.write(first, { ...first, revision: 1, phase: "staged" })).rejects.toThrow("Stale")
  await a.write(next, { ...next, revision: 2, phase: "staged" })
  expect((await a.read("child"))?.phase).toBe("staged")
})
test("committed bytes survive close/reopen and released custody transfers with a newer revision", async () => {
  const file = path(),
    a = await open(file)
  await a.claim("child", a.owner, record(a.owner))
  a.close()
  const b = await open(file)
  const recovered = await b.claim("child", b.owner)
  expect(recovered.owner).toBe(b.owner)
  expect(recovered.revision).toBe(1)
  await expect(a.read("child")).rejects.toThrow("closed")
})
test("live and unknown owners are never stolen", async () => {
  for (const verdict of ["alive", "unknown"] as const) {
    const file = path(),
      a = await open(file),
      b = await open(file, async () => verdict)
    await a.claim("child", a.owner, record(a.owner))
    await expect(b.claim("child", b.owner)).rejects.toThrow("live or unverified")
    expect((await a.read("child"))?.revision).toBe(0)
  }
})
test("OS probe sees the actual process alive and null identity is not proof of death", async () => {
  expect(await probeJournalOwner({ pid: process.pid, start: null })).toBe("unknown")
  const file = path(),
    a = await open(file),
    b = await open(file)
  await a.claim("child", a.owner, record(a.owner))
  expect(b.owner).not.toBe(a.owner)
  await expect(b.claim("child", b.owner)).rejects.toThrow("live or unverified")
})
test("competing dead-owner claims compare the post-probe snapshot atomically", async () => {
  const file = path(),
    a = await open(file)
  await a.claim("child", a.owner, record(a.owner))
  let release!: () => void
  const wait = new Promise<void>((yes) => (release = yes))
  const b = await open(file, async () => {
      await wait
      return "dead"
    }),
    c = await open(file, async () => {
      await wait
      return "dead"
    })
  const claims = [b.claim("child", b.owner), c.claim("child", c.owner)]
  release()
  const results = await Promise.allSettled(claims)
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1)
  expect(results.filter((x) => x.status === "rejected")).toHaveLength(1)
})
test("closing during an owner probe prevents a late transfer", async () => {
  const file = path(),
    a = await open(file)
  await a.claim("child", a.owner, record(a.owner))
  let release!: () => void
  const wait = new Promise<void>((yes) => (release = yes))
  const b = await open(file, async () => {
    await wait
    return "dead"
  })
  const pending = b.claim("child", b.owner)
  b.close()
  release()
  await expect(pending).rejects.toThrow("closed")
  expect((await a.read("child"))?.owner).toBe(a.owner)
})
test("foreign owner, identity replacement, revision jumps and malformed records are refused", async () => {
  const a = await open(),
    initial = record(a.owner)
  await a.claim("child", a.owner, initial)
  await expect(a.claim("child", "foreign")).rejects.toThrow("Foreign")
  await expect(a.write(initial, { ...initial, revision: 2 })).rejects.toThrow("fence")
  await expect(
    a.write(initial, { ...initial, revision: 1, locator: { ...initial.locator, sessionID: "other" as never } }),
  ).rejects.toThrow("identity")
  await expect(a.claim("bad", a.owner, { ...initial, key: "bad", phase: "invalid" as never })).rejects.toThrow(
    "Invalid",
  )
})
test("foreign databases and symlink database paths are rejected without adopting their data", async () => {
  const file = path()
  const db = new Database(file)
  db.exec("CREATE TABLE unrelated (value TEXT)")
  db.close()
  await expect(openChildJournal({ path: file })).rejects.toThrow("Foreign")
  const alias = join(defined(directories.at(-1)), "alias.sqlite")
  symlinkSync(file, alias, "file")
  await expect(openChildJournal({ path: alias })).rejects.toThrow("link")
})
test("an existing linked ancestor is taken at its physical path while a linked database file stays refused", async () => {
  const real = mkdtempSync(join(tmpdir(), "omo-child-journal-real-")),
    holder = mkdtempSync(join(tmpdir(), "omo-child-journal-link-"))
  directories.push(real, holder)
  const linked = join(holder, "state-root")
  symlinkSync(real, linked, process.platform === "win32" ? "junction" : "dir")
  const journal = await open(join(linked, "nested", "state.sqlite"))
  await journal.claim("child", journal.owner, record(journal.owner))
  expect(existsSync(join(real, "nested", "state.sqlite"))).toBe(true)
  const alias = join(linked, "nested", "alias.sqlite")
  symlinkSync(join(real, "nested", "state.sqlite"), alias, "file")
  await expect(openChildJournal({ path: alias })).rejects.toThrow("link")
})
test("a corrupted record fails closed instead of erasing custody", async () => {
  const file = path(),
    a = await open(file)
  await a.claim("child", a.owner, record(a.owner))
  const db = new Database(file)
  db.query("UPDATE children SET body=? WHERE key=?").run('{"key":"child"}', "child")
  db.close()
  await expect(a.read("child")).rejects.toThrow("Corrupt")
})

test("prototype-shaped receipt IDs cannot disappear during schema normalization", async () => {
  const a = await open(),
    initial = record(a.owner)
  for (const key of ["__proto__", "constructor", "prototype"]) {
    await expect(a.claim("child", a.owner, { ...initial, receipts: { [key]: "pending" } })).rejects.toThrow("Unsafe")
    expect(await a.read("child")).toBeUndefined()
  }
})
test("unsafe SQLite versions are rejected even on an otherwise empty file", async () => {
  const file = path(),
    db = new Database(file)
  db.exec("PRAGMA user_version=2")
  db.close()
  await expect(openChildJournal({ path: file })).rejects.toThrow("unsupported")
})

test("synchronous observation custody validates the whole current row and rejects renewed fences", async () => {
  const journal = await open(),
    first = await journal.claim("child", journal.owner, record(journal.owner))
  expect(() => journal.assertCurrent(first)).not.toThrow()
  expect(() => journal.assertCurrent({ ...first, phase: "accepted" })).toThrow("fence")
  expect(() => journal.assertCurrent({ ...first, owner: "foreign" })).toThrow("Foreign")
  const renewed = await journal.claim("child", journal.owner)
  expect(() => journal.assertCurrent(first)).toThrow("fence")
  expect(() => journal.assertCurrent(renewed)).not.toThrow()
  journal.close()
  expect(() => journal.assertCurrent(renewed)).toThrow("closed")
})

test("synchronous observation refuses corrupted durable custody", async () => {
  const file = path(),
    journal = await open(file),
    first = await journal.claim("child", journal.owner, record(journal.owner))
  const db = new Database(file)
  db.query("UPDATE children SET body=? WHERE key=?").run('{"key":"child"}', "child")
  db.close()
  expect(() => journal.assertCurrent(first)).toThrow("Corrupt")
})
test("synchronous checkpoint commits exact SQLite CAS before immediate current-row observation", async () => {
  const journal = await open(),
    first = await journal.claim("child", journal.owner, record(journal.owner)),
    next = { ...first, revision: first.revision + 1, phase: "staged" as const }
  expect(journal.writeSync(first, next)).toBeUndefined()
  expect(journal.assertCurrent(next)).toBeUndefined()
  expect(() => journal.assertCurrent(first)).toThrow("fence")
  expect(() => journal.writeSync(first, next)).toThrow("Stale")
  expect(await journal.read("child")).toEqual(next)
  const accepted = { ...next, revision: next.revision + 1, phase: "accepted" as const }
  await journal.write(next, accepted)
  expect(() => journal.assertCurrent(accepted)).not.toThrow()
  journal.close()
  expect(() => journal.writeSync(accepted, { ...accepted, revision: accepted.revision + 1 })).toThrow("closed")
})

// Storage contract: the durable parking descriptor (parked is NOT closed) round-trips exactly and
// malformed parking state can never be persisted as a receipt.
test("parking descriptor survives actual SQLite reopen with exact ordered rules while phase stays truthful", async () => {
  const file = path(),
    a = await open(file),
    initial = await a.claim("child", a.owner, { ...record(a.owner), phase: "accepted" })
  const parking = {
    format: 1 as const,
    state: "parked" as const,
    id: "park-1",
    owner: a.owner,
    original: {
      present: true,
      rules: [
        { action: "read", resource: "*", effect: "allow" as const },
        { action: "edit", resource: "/x", effect: "ask" as const },
      ],
    },
    fingerprint: "a".repeat(64),
    marker: "omo.native-task.parking" as const,
    agent: "build",
    nativeEpoch: 3,
    intentRevision: 1,
    readback: "verified" as const,
  }
  a.writeSync(initial, { ...initial, revision: 1, parking })
  a.close()
  const row = await (await open(file)).read("child")
  expect(row?.parking).toEqual(parking)
  expect(row?.phase).toBe("accepted")
})

test("malformed parking descriptors refuse before actual journal insertion", async () => {
  const a = await open(),
    base = {
      format: 1 as const,
      state: "intent" as const,
      id: "park-1",
      owner: a.owner,
      original: { present: false, rules: [] },
      fingerprint: "b".repeat(64),
      marker: "omo.native-task.parking" as const,
      intentRevision: 1,
    }
  for (const parking of [
    { ...base, state: "parked" as const },
    { ...base, state: "conflict" as const },
    { ...base, readback: "verified" as const },
    { ...base, fingerprint: "short" },
    { ...base, marker: "foreign.marker" },
    { ...base, original: { present: true, rules: [{ action: "*", resource: "*", effect: "maybe" }] } },
    { ...base, token: "capability" },
  ]) {
    await expect(a.claim("child", a.owner, { ...record(a.owner), parking } as never)).rejects.toThrow("Invalid")
    expect(await a.read("child")).toBeUndefined()
  }
})

function taskRow(owner: string, key: string, sessionID: string, generation: number): ChildRecord {
  const base = record(owner, key)
  return { ...base, locator: { ...base.locator, sessionID: sessionID as never, generation } }
}

test("an expunged task's custody rows leave only their session claim and locator generation behind", async () => {
  // given a journal holding two runs of an expunged task and a row of another task
  const file = path(),
    a = await open(file)
  await a.claim("st_gone:0", a.owner, taskRow(a.owner, "st_gone:0", "ses_gone_0", 3))
  await a.claim("st_gone:1", a.owner, taskRow(a.owner, "st_gone:1", "ses_gone_1", 7))
  await a.claim("st_kept:0", a.owner, taskRow(a.owner, "st_kept:0", "ses_kept", 2))
  expect(a.taskIDs()).toEqual(["st_gone", "st_kept"])

  // when the expunged task's rows are dropped
  const empty = await a.expungeTask("st_gone")

  // then its rows are gone, the other task's row stays and ownership and the generation floor still count it
  expect(empty).toBe(true)
  expect(await a.read("st_gone:0")).toBeUndefined()
  expect(await a.read("st_gone:1")).toBeUndefined()
  expect((await a.read("st_kept:0"))?.locator.sessionID).toBe("ses_kept" as never)
  expect(a.taskIDs()).toEqual(["st_kept"])
  expect([...readStoredChildSessionIDs(file)].sort()).toEqual(["ses_gone_0", "ses_gone_1", "ses_kept"])
  expect(readStoredLocatorGenerationFloor(file)).toBe(7)
})

test("an expunge keeps a row whose owner is live or unverified and drops it once that owner released it", async () => {
  for (const verdict of ["alive", "unknown"] as const) {
    // given a row owned by another runtime that is live or cannot be proven dead
    const file = path(),
      holder = await open(file),
      sweeper = await open(file, async () => verdict)
    await holder.claim("st_held:0", holder.owner, taskRow(holder.owner, "st_held:0", "ses_held", 1))

    // when another runtime expunges the task
    const empty = await sweeper.expungeTask("st_held")

    // then the custody row stays with its owner
    expect(empty).toBe(false)
    expect((await sweeper.read("st_held:0"))?.owner).toBe(holder.owner)

    // when the holder releases its custody, the next expunge drops the row
    holder.close()
    expect(await sweeper.expungeTask("st_held")).toBe(true)
    expect(await sweeper.read("st_held:0")).toBeUndefined()
  }
})

test("an expunge leaves a corrupt row for inspection and refuses a malformed task id", async () => {
  // given a task with a corrupt run and a readable run of its own
  const file = path(),
    a = await open(file)
  await a.claim("st_bad:0", a.owner, taskRow(a.owner, "st_bad:0", "ses_bad", 1))
  await a.claim("st_bad:1", a.owner, taskRow(a.owner, "st_bad:1", "ses_bad_1", 2))
  const raw = new Database(file)
  raw.query("UPDATE children SET body='{' WHERE key='st_bad:0'").run()
  raw.close()

  // when the task is expunged
  // then neither row changed and no session claim was written
  expect(await a.expungeTask("st_bad")).toBe(false)
  expect(a.taskIDs()).toEqual(["st_bad"])
  expect((await a.read("st_bad:1"))?.locator.sessionID).toBe("ses_bad_1" as never)
  const claims = new Database(file, { readonly: true })
  expect(claims.query("SELECT count(*) AS n FROM expunged_sessions").get()).toEqual({ n: 0 })
  claims.close()
  await expect(a.expungeTask("st_bad:0")).rejects.toThrow("Invalid child journal task id")
})

test("an expunge is all or nothing across a task's runs when another runtime still holds one of them", async () => {
  // given a task whose first run this journal owns and whose second run a live runtime holds
  const file = path(),
    holder = await open(file),
    sweeper = await open(file, async () => "alive")
  await sweeper.claim("st_split:0", sweeper.owner, taskRow(sweeper.owner, "st_split:0", "ses_split_0", 1))
  await holder.claim("st_split:1", holder.owner, taskRow(holder.owner, "st_split:1", "ses_split_1", 2))

  // when this journal expunges the task
  const dropped = await sweeper.expungeTask("st_split")

  // then no run of the task changed, the own one included
  expect(dropped).toBe(false)
  expect((await sweeper.read("st_split:0"))?.owner).toBe(sweeper.owner)
  expect((await sweeper.read("st_split:1"))?.owner).toBe(holder.owner)
  expect([...readStoredChildSessionIDs(file)].sort()).toEqual(["ses_split_0", "ses_split_1"])
  expect(readStoredLocatorGenerationFloor(file)).toBe(2)

  // when the holder releases its run, the next expunge drops both runs together
  holder.close()
  expect(await sweeper.expungeTask("st_split")).toBe(true)
  expect(sweeper.taskIDs()).toEqual([])
  expect([...readStoredChildSessionIDs(file)].sort()).toEqual(["ses_split_0", "ses_split_1"])
})

test("an expunge whose confirmation fails inside the transaction changes nothing", async () => {
  // given a task this journal owns
  const a = await open()
  await a.claim("st_back:0", a.owner, taskRow(a.owner, "st_back:0", "ses_back", 1))

  // when its record came back before the custody transaction
  const dropped = await a.expungeTask("st_back", () => false)

  // then the row stays
  expect(dropped).toBe(false)
  expect((await a.read("st_back:0"))?.owner).toBe(a.owner)
})

test("the ownership readers answer from one snapshot while another process moves a row to its expunged claim", async () => {
  for (const reader of ["sessions", "floor"] as const) {
    // given a released custody row of session ses_still_owned at locator generation 7
    const file = path()
    const seed = await open(file)
    await seed.claim("st_moved:0", seed.owner, taskRow(seed.owner, "st_moved:0", "ses_still_owned", 7))
    seed.close()
    const writer = join(file, "..", "expunge-writer.ts")
    writeFileSync(
      writer,
      `import { openChildJournal } from ${JSON.stringify(join(import.meta.dir, "child-journal.ts"))}
const journal = await openChildJournal({ path: ${JSON.stringify(file)} })
const moved = await journal.expungeTask("st_moved")
journal.close()
if (!moved) process.exit(3)`,
    )
    const read = () =>
      reader === "sessions"
        ? readStoredChildSessionIDs(file).has("ses_still_owned")
        : readStoredLocatorGenerationFloor(file)
    const steady = reader === "sessions" ? true : 7
    expect(read()).toBe(steady)

    // when another process commits the expunge right before the reader reads the custody rows
    const original = Database.prototype.query
    let moved: number | null = null
    const query = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
      if (moved === null && sql === "SELECT body FROM children")
        moved = spawnSync(process.execPath, [writer], { windowsHide: true }).status
      return original.call(this, sql)
    } as typeof original)
    let during: boolean | number
    try {
      during = read()
    } finally {
      query.mockRestore()
    }

    // then the move committed and the reader still answered the steady value, before and after it
    expect(moved).toBe(0)
    expect(during).toBe(steady)
    expect(read()).toBe(steady)
    expect(existsSync(file)).toBe(true)
  }
})
