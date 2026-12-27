import { expect, test } from "bun:test"
import { access, mkdir, symlink, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"
import { markIsolationSaved } from "./saved-mark"
import { sweepStaleIsolations } from "./sweep"
import { backend, fixture } from "./test-fixture"

test("sweep stops dead backends, retains live/foreign/unknown/retained and skips symlinks", async () => {
  const { root, repoRoot } = await fixture()
  const sweepRoot = join(root, "wt")
  await mkdir(sweepRoot)
  const kinds = ["dead", "live", "foreign", "unknown", "retained"] as const
  for (const [i, kind] of kinds.entries()) {
    const name = `t${String(i).padStart(10, "0")}${kind === "retained" ? ".retained-1-x" : ""}`
    const base = join(sweepRoot, name)
    await mkdir(join(base, "m"), { recursive: true })
    await writeFile(
      join(base, ".omo-isolation-owner.json"),
      JSON.stringify({
        id: kind,
        hostname: kind === "foreign" ? "foreign.example" : hostname(),
        created_at: 0,
        host: { pid: i + 1, start_identity: null },
      }),
    )
    await writeFile(join(base, ".omo-isolation-backend.json"), JSON.stringify({ backend: "rcopy" }))
    await markIsolationSaved(base, [])
  }
  await symlink(repoRoot, join(sweepRoot, "t9999999999"), "dir")
  const stopped: string[] = []
  const result = await sweepStaleIsolations([sweepRoot], {
    probe: { pidAlive: (pid) => (pid === 2 ? "alive" : pid === 4 ? "unknown" : "dead") },
    backends: [
      backend({
        stop: async (merged) => {
          await access(merged)
          stopped.push(merged)
        },
      }),
    ],
  })
  expect(result.reclaimed).toEqual([join(sweepRoot, "t0000000000")])
  expect(stopped).toEqual([join(sweepRoot, "t0000000000/m")])
  expect(result.kept).toHaveLength(4)
  expect(result.skipped).toEqual([{ path: join(sweepRoot, "t9999999999"), reason: "not a directory" }])
  await access(repoRoot)
})
test("sweep keeps dead trees when backend teardown fails", async () => {
  const { root } = await fixture()
  const base = join(root, "t0123456789")
  await mkdir(base)
  await writeFile(
    join(base, ".omo-isolation-owner.json"),
    JSON.stringify({
      id: "dead",
      hostname: hostname(),
      created_at: 0,
      host: { pid: 1, start_identity: null },
    }),
  )
  await writeFile(join(base, ".omo-isolation-backend.json"), JSON.stringify({ backend: "rcopy" }))
  await markIsolationSaved(base, [])
  const result = await sweepStaleIsolations([root], {
    probe: { pidAlive: () => "dead" },
    backends: [
      backend({
        stop: async () => {
          throw new Error("unmount denied")
        },
      }),
    ],
  })
  expect(result.reclaimed).toEqual([])
  expect(result.skipped.some((entry) => entry.path === base && entry.reason.includes("unmount denied"))).toBe(true)
  await access(base)
})

test("sweep removes a dead clone only with proof that its work was saved", async () => {
  const { root } = await fixture()
  const names = ["t0000000001", "t0000000002", "t0000000003"]
  const [unproven, marked, recorded] = names.map((name) => join(root, name))
  if (unproven === undefined || marked === undefined || recorded === undefined) throw new Error("no clones")
  for (const base of [unproven, marked, recorded]) {
    await mkdir(join(base, "m"), { recursive: true })
    await writeFile(
      join(base, ".omo-isolation-owner.json"),
      JSON.stringify({ id: "dead", hostname: hostname(), created_at: 0, host: { pid: 1, start_identity: null } }),
    )
    await writeFile(join(base, ".omo-isolation-backend.json"), JSON.stringify({ backend: "rcopy" }))
  }
  await markIsolationSaved(marked, [])

  const result = await sweepStaleIsolations([root], {
    probe: { pidAlive: () => "dead" },
    backends: [backend({ stop: async () => {} })],
    saved: new Set([recorded]),
  })

  expect(result.reclaimed.toSorted()).toEqual([marked, recorded])
  expect(result.kept).toEqual([unproven])
  await access(unproven)
})

test("sweep keeps a dead clone whose saved mark no longer matches its patch, whatever the caller's records say", async () => {
  const { root } = await fixture()
  const base = join(root, "t0000000001")
  await mkdir(join(base, "m"), { recursive: true })
  await writeFile(join(base, ".omo-isolation-backend.json"), JSON.stringify({ backend: "rcopy" }))
  await writeFile(
    join(base, ".omo-isolation-owner.json"),
    JSON.stringify({ id: "dead", hostname: hostname(), created_at: 0, host: { pid: 1, start_identity: null } }),
  )
  const patch = join(root, "root.patch")
  await writeFile(patch, "whole patch")
  await markIsolationSaved(base, [patch])
  await writeFile(patch, "whole")

  const result = await sweepStaleIsolations([root], {
    probe: { pidAlive: () => "dead" },
    backends: [backend({ stop: async () => {} })],
    saved: new Set([base]),
  })

  expect(result.reclaimed).toEqual([])
  expect(result.kept).toEqual([base])
})

test("sweep reports nothing for a root that does not exist", async () => {
  const { root } = await fixture()
  const result = await sweepStaleIsolations([join(root, "absent")], {
    probe: { pidAlive: () => "dead" },
    backends: [],
  })
  expect(result).toEqual({ reclaimed: [], kept: [], skipped: [] })
})
