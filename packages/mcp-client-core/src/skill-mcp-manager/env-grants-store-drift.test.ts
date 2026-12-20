// Contract: the vendored store (omo-opencode cannot depend on senpi) and the pinned senpi store share one grants
// file, so they must read, write, digest and refuse exactly alike. A bundle-only senpi ships its store inside a shared
// chunk, so the contract is checked by driving both implementations, not by comparing their code.
import { afterEach, expect, test } from "bun:test"
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as senpi from "@code-yeongyu/senpi/mcp-env-grants"

import * as vendored from "./env-grants-store"

type Store = Pick<
  typeof vendored,
  "addGrant" | "read" | "list" | "revoke" | "declarationDigest" | "resolveGrantsStorePath"
>

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function storePath(): string {
  const root = mkdtempSync(join(tmpdir(), "omo-env-grants-parity-"))
  roots.push(root)
  return join(root, "mcp-env-grants.json")
}

const identity = {
  sourcePath: "/project/.agents/skills/demo/mcp.json",
  sourceKind: "sidecar",
  projectRoot: "/project",
  serverName: "demo",
  raw: { command: "node", args: ["server.js"], env: { TOKEN: "env:TOKEN" } },
  cwdBase: "/project",
}
const label = { project: "/project", skill: "demo", server: "demo" }

async function drive(store: Store, path: string) {
  const digest = store.declarationDigest(identity)
  const steps = [
    await store.addGrant(path, digest, label, ["TOKEN", "API_KEY"]),
    await store.addGrant(path, digest, label, ["TOKEN", "EXTRA"]),
    await store.revoke(path, digest, ["EXTRA"]),
  ]
  const listed = await store.list(path)
  const refusals = await Promise.all([
    store.addGrant(path, "not-a-digest", label, ["TOKEN"]).then(
      () => "accepted",
      (error: unknown) => (error as Error).name,
    ),
    store.addGrant(path, digest, label, ["BAD=NAME"]).then(
      () => "accepted",
      (error: unknown) => (error as Error).name,
    ),
  ])
  return { digest, steps, listed, refusals, file: readFileSync(path, "utf8") }
}

test("#given the same operations #when run through the vendored and the pinned senpi store #then results, file bytes and refusals agree", async () => {
  // when
  const ours = await drive(vendored, storePath())
  const theirs = await drive(senpi, storePath())

  // then
  expect(ours).toEqual(theirs)
})

test("#given a file one store wrote #when the other store reads and updates it #then both see the same snapshot", async () => {
  // given
  const path = storePath()
  const digest = vendored.declarationDigest(identity)
  await vendored.addGrant(path, digest, label, ["TOKEN"])

  // when
  const readBySenpi = await senpi.read(path)
  const readByVendored = await vendored.read(path)
  await senpi.addGrant(path, digest, label, ["API_KEY"])

  // then
  expect(readBySenpi).toEqual(readByVendored)
  expect(await vendored.read(path)).toEqual({
    version: 1,
    generation: 2,
    grants: { [digest]: { label, names: ["API_KEY", "TOKEN"] } },
  })
})

test("#given a config dir #when each store resolves the grants file #then the path is the same", () => {
  expect(vendored.resolveGrantsStorePath("/cfg")).toBe(senpi.resolveGrantsStorePath("/cfg"))
})

for (const [name, observe, addGrant, revoke, declarationDigest] of [
  ["vendored", vendored.observe, senpi.addGrant, senpi.revoke, senpi.declarationDigest],
  ["senpi", senpi.observe, vendored.addGrant, vendored.revoke, vendored.declarationDigest],
] as const) {
  test(`#given a ${name} observer #when its peer revokes then skips a generation #then it invalidates conservatively only on the gap`, async () => {
    const path = storePath()
    const digest = declarationDigest(identity)
    await addGrant(path, digest, label, ["TOKEN", "API_KEY"])
    // Prepare generation four outside the watched directory so staging cannot trigger a read during replacement.
    const staged = storePath()
    copyFileSync(path, staged)
    await revoke(staged, digest, ["TOKEN"])
    await addGrant(staged, digest, label, ["EXTRA"])
    await revoke(staged, digest, ["API_KEY"])
    const revoked = Promise.withResolvers<boolean>()
    const stop = await observe(path, ({ snapshot, conservative }) => {
      const names = snapshot.grants[digest]?.names
      if (snapshot.generation === 2 && names?.length === 1 && names[0] === "API_KEY") revoked.resolve(conservative)
    })
    try {
      await revoke(path, digest, ["TOKEN"])
      expect(await revoked.promise).toBe(false)
    } finally {
      stop()
    }
    const replica = storePath()
    copyFileSync(path, replica)
    const skipped = Promise.withResolvers<boolean>()
    const stopReplica = await observe(replica, ({ snapshot, conservative }) => {
      if (snapshot.generation === 4 && snapshot.grants[digest]?.names.join() === "EXTRA") skipped.resolve(conservative)
    })
    try {
      renameSync(staged, replica)
      expect(await skipped.promise).toBe(true)
    } finally {
      stopReplica()
    }
  })
}
