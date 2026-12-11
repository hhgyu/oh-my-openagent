import { expect, test } from "bun:test"

import { useMemoryHookMigration } from "./hook-migration"

test("#given two copies of the Git module #when a sidecar runs migration #then it uses the latest live registration", async () => {
  const entry = new URL("./hook-migration.ts", import.meta.url)
  entry.searchParams.set("bundle", "sidecar")
  const sidecar: typeof import("./hook-migration") = await import(entry.href)
  const seen: string[] = []
  const releaseHost = useMemoryHookMigration(async (repo) => {
    seen.push(`host:${repo}`)
  })
  const releaseOther = sidecar.useMemoryHookMigration(async (repo) => {
    seen.push(`other:${repo}`)
  })
  try {
    await sidecar.migrateRegisteredMemoryHooks("first")
    releaseOther()
    await sidecar.migrateRegisteredMemoryHooks("second")

    expect(seen).toEqual(["other:first", "host:second"])
  } finally {
    releaseOther()
    releaseHost()
  }
})
