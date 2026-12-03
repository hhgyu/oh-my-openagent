// Writers register the migration without pulling the hook scripts into read-only Git bundles.
type MemoryHookMigration = (repoDir: string) => void

let registered: MemoryHookMigration | undefined

export function useMemoryHookMigration(migrate: MemoryHookMigration): () => void {
  registered = migrate
  return () => {
    if (registered === migrate) registered = undefined
  }
}

export function migrateRegisteredMemoryHooks(repoDir: string): void {
  registered?.(repoDir)
}
