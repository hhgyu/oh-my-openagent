// Writers register the migration without pulling the hook scripts into read-only Git bundles.
type MemoryHookMigration = (repoDir: string) => Promise<unknown>

const registered = new Map<symbol, MemoryHookMigration>()

export function useMemoryHookMigration(migrate: MemoryHookMigration): () => void {
  const key = Symbol()
  registered.set(key, migrate)
  return () => {
    registered.delete(key)
  }
}

export async function migrateRegisteredMemoryHooks(repoDir: string): Promise<void> {
  await registered.values().next().value?.(repoDir)
}
