import { isAbsolute, relative, resolve, sep } from "node:path"
import { isDarwinAutomountTriggerPath } from "@oh-my-opencode/utils/path-containment"
import { readFile, realpath, stat } from "../fs/resilient"
import { validateMemoryPath } from "../memfs/paths"
import { memoryContentVersion, UNSTABLE_MEMORY_READ_VERSION, type MemoryReadVersions } from "./observed-versions"

interface ReadStarted {
  readonly path: string
  readonly target: string
  readonly canonical: string
  readonly stamp: string | undefined
}

const MAX_PENDING_READS = 256

/** Belongs to one live session binding, not to the repository shared by its writers. */
export function createMemoryReadObservations(repo: string) {
  const pending = new Map<string, ReadStarted>()
  const versions = new Map<string, string>()
  const aliases = new Map<string, string>()
  const root = resolve(repo)

  function record({ target, canonical }: ReadStarted, version: string) {
    versions.set(target, version)
    versions.set(canonical, version)
    aliases.delete(canonical)
    if (target !== canonical) aliases.set(target, canonical)
    if (version === UNSTABLE_MEMORY_READ_VERSION) {
      for (const [alias, destination] of aliases) {
        if (destination === canonical) versions.set(alias, version)
      }
    }
  }

  return {
    async start(call: string, path: string): Promise<void> {
      if (!path.endsWith(".md") || isDarwinAutomountTriggerPath(path)) return
      const [realRoot, canonical] = await Promise.all([tryRealpath(root), tryRealpath(path)])
      if (realRoot === undefined || canonical === undefined) return
      let target: string
      try {
        validateMemoryPath(realRoot, canonical)
        const lexical = relative(root, path)
        target =
          lexical === ".." || lexical.startsWith(`..${sep}`) || isAbsolute(lexical)
            ? resolve(root, relative(realRoot, canonical))
            : validateMemoryPath(root, path)
      } catch {
        return // Not a writable path in this memory repository.
      }
      const stamp = await fileStamp(path)
      if (!pending.has(call) && pending.size === MAX_PENDING_READS) {
        const oldest = pending.entries().next().value
        if (oldest !== undefined) {
          pending.delete(oldest[0])
          // No result can prove what the evicted read saw. Require a fresh read instead of allowing a blind write.
          record(oldest[1], UNSTABLE_MEMORY_READ_VERSION)
        }
      }
      pending.set(call, { path, target, canonical, stamp })
    },
    async finish(call: string, succeeded: boolean): Promise<void> {
      const read = pending.get(call)
      pending.delete(call)
      if (read === undefined || !succeeded) return
      const { path, canonical, stamp } = read
      // Bracket the native read (including ranged/truncated output) and our byte read.
      // Never treat a newer file as the version delivered to the model.
      let version = UNSTABLE_MEMORY_READ_VERSION
      if (stamp !== undefined && stamp === (await fileStamp(path)) && canonical === (await tryRealpath(path))) {
        const bytes = await readFile(canonical).catch(() => undefined)
        if (bytes !== undefined && stamp === (await fileStamp(path)) && canonical === (await tryRealpath(path))) {
          version = memoryContentVersion(bytes)
        }
      }
      record(read, version)
    },
    snapshot(): MemoryReadVersions {
      return versions.size === 0 ? {} : { expectedVersions: new Map(versions), observedAliases: new Map(aliases) }
    },
  }
}

async function fileStamp(path: string): Promise<string | undefined> {
  const info = await stat(path, { bigint: true }).catch(() => undefined)
  return info?.isFile() ? `${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}` : undefined
}

function tryRealpath(path: string): Promise<string | undefined> {
  return realpath(path).catch(() => undefined)
}
