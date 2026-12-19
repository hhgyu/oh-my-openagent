import { afterEach, expect, test } from "bun:test"
import { readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"

import { createRunnerHarness } from "./runner.test-support"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function retiredExtension() {
  const error = new Error("stale extension generation after reload")
  const harness = await createRunnerHarness({
    childMode: "noop",
    resolveSessionModel: () => {
      throw error
    },
  })
  roots.push(harness.root)
  return { ...harness, error }
}

test("a launch-time extension error releases the slot immediately without consuming journal progress", async () => {
  const { runner, run, journal, error, spawnCalls, reserveAgain } = await retiredExtension()
  const before = await journal.getState()
  await expect(runner.launch(run)).rejects.toBe(error)
  expect(spawnCalls).toHaveLength(0)
  expect(await journal.getState()).toEqual(before)
  expect((await reserveAgain()).runId).not.toBe(run.runId)
})

test("failed launch leaves pending work for a healthy launcher", async () => {
  const { runner, run, store, identity, error } = await retiredExtension()
  const queued = await store.tryReserve(run.request)
  expect(queued.status).toBe("pending")
  const path = join(identity.paths.reflection, "pending.json")
  const before = await readFile(path, "utf8")
  await expect(runner.launch(run)).rejects.toBe(error)
  expect((await store.readState()).active).toBeUndefined()
  expect(await readFile(path, "utf8")).toBe(before)
})

test("a late launch failure cannot release the next reservation", async () => {
  const { runner, run, store, error, reserveAgain } = await retiredExtension()
  await store.complete(run.runId, "failed")
  const next = await reserveAgain()
  await expect(runner.launch(run)).rejects.toBe(error)
  expect((await store.readState()).active).toEqual(next)
})

test("a reused run ID does not authorize cleanup of another launch generation", async () => {
  const { runner, run, store, error } = await retiredExtension()
  const earlier = { ...run, reservedAt: "2000-01-01T00:00:00.000Z" }
  await expect(runner.launch(earlier)).rejects.toBe(error)
  expect((await store.readState()).active).toEqual(run)
})

test("a late runner failure leaves a replacement ledger and its worktree untouched", async () => {
  let ledgerPath = ""
  let replacement = ""
  const harness = await createRunnerHarness({
    childMode: "noop",
    resolveAndPreflightLaunch: async ({ attempt, candidates }) => {
      await attempt(candidates[0], 1, undefined)
      const ledger = JSON.parse(await readFile(ledgerPath, "utf8"))
      replacement = JSON.stringify({
        ...ledger,
        startedAt: new Date(Date.parse(ledger.startedAt) + 1000).toISOString(),
      })
      await writeFile(ledgerPath, replacement)
      throw new Error("late launcher failure")
    },
  })
  roots.push(harness.root)
  ledgerPath = join(harness.identity.paths.reflection, "runs", harness.run.runId, "ledger.json")
  await expect(harness.runner.launch(harness.run)).rejects.toThrow("Finalization ledger mismatch")
  expect(await readFile(ledgerPath, "utf8")).toBe(replacement)
  expect(existsSync(JSON.parse(replacement).worktreeDir)).toBe(true)
  expect((await harness.store.readState()).active).toEqual(harness.run)
})
