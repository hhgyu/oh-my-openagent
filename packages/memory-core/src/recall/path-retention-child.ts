// Run by text-store.test.ts in a process of its own, so that the heap holds nothing but what these loads keep.
// Prints how many bytes the heap grew over many revisions that each change one note of a large listing.

import { heapStats } from "bun:jsc"
import { join } from "node:path"
import { mkdir } from "../fs/resilient"
import { GitMemoryRepo } from "../git"
import { parseLsTreeBlobs } from "../git/repo-tree"
import { RecallCorpusCache } from "./provider"

const NOTES = 2_000
const REVISIONS = 60

const [dir = "", mode] = process.argv.slice(2)
const oids = Array.from({ length: NOTES }, (_, note) => String(note).padStart(40, "0"))
let revision = 0

class ListedRepo extends GitMemoryRepo {
  override async lsTreeBlobs() {
    const records = oids.map((oid, note) => `100644 blob ${oid}\treference/${"long-folder-name/".repeat(8)}n${note}.md`)
    return parseLsTreeBlobs(Buffer.from(records.join("\0"), "utf8").toString("utf8"))
  }

  override async readBlobs(wanted: readonly string[]) {
    return new Map(wanted.map((oid) => [oid, `---\ndescription: note\n---\n${oid}\n`]))
  }
}

await mkdir(join(dir, ".git"), { recursive: true })
const repo = new ListedRepo({ dir, agentId: "recall-agent" })
const cache = new RecallCorpusCache({
  head: async () => String(revision),
  ...(mode === "store" ? { termStore: () => import("./bm25-persist") } : {}),
})

function heapBytes(): number {
  Bun.gc(true)
  const { heapSize, extraMemorySize } = heapStats()
  return heapSize + extraMemorySize
}

await cache.load(repo)
const before = heapBytes()
for (revision = 1; revision <= REVISIONS; revision += 1) {
  oids[revision] = `${revision}`.padStart(40, "f")
  await cache.load(repo)
}
revision = REVISIONS
const after = heapBytes()
// The cache is used after the measurement, so it cannot have been collected before it.
const { documents } = await cache.load(repo)
console.log(JSON.stringify({ documents: documents.length, grown: after - before }))
