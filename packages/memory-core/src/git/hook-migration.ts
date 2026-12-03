// Writers register the migration without pulling the hook scripts into read-only Git bundles.
type MemoryHookMigration = (repoDir: string) => Promise<unknown>
type Registration = { readonly migrate: MemoryHookMigration }
const KEY = Symbol.for("omo.memory.hook-migration")
const slot: typeof globalThis & { [KEY]?: Registration[] } = globalThis

export function useMemoryHookMigration(migrate: MemoryHookMigration): () => void {
  // Built sidecars have their own copy of this module, but run in the same process as the host.
  const registrations = (slot[KEY] ??= [])
  const registration = { migrate }
  registrations.push(registration)
  return () => {
    const index = registrations.indexOf(registration)
    if (index >= 0) registrations.splice(index, 1)
  }
}

export async function migrateRegisteredMemoryHooks(repoDir: string): Promise<void> {
  // Each host supplies the full migration; only the latest live registration needs to run it.
  await slot[KEY]?.at(-1)?.migrate(repoDir)
}
