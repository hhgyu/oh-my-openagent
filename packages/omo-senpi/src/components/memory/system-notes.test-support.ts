import type { CommittedNotesReader } from "@oh-my-opencode/memory-core/commands/tokens"

/** A stubbed commit holding these notes: each body behind an ordinary header, listed and read like git blobs. */
export function systemNotes(bodies: Readonly<Record<string, string>>): CommittedNotesReader {
  const paths = Object.keys(bodies)
  return {
    lsTreeBlobs: async () => paths.map((path) => ({ path, oid: path })),
    readBlobs: async (oids) => new Map(oids.map((oid) => [oid, `---\ndescription: d\n---\n${bodies[oid]}`])),
  }
}
