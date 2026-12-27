import { randomUUID } from "node:crypto"
import { readdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { processOwnerProbe } from "./process-identity"

const TEMPORARY_NAME = /\.(\d+)\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/

/** A killed write leaves its temporary file behind; its name says which process was writing it. */
export async function removeStaleTemporaries(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) await removeStaleTemporaries(path)
    else {
      const writer = TEMPORARY_NAME.exec(entry.name)?.[1]
      if (writer !== undefined && (await processOwnerProbe.pidAlive(Number(writer), null)) === "dead")
        await rm(path, { force: true })
    }
  }
}

/** A reader sees the old content or the new one, never a part of either. */
export async function writeFileAtomic(path: string, data: string, mode?: number): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, data, { flag: "wx", ...(mode === undefined ? {} : { mode }) })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}
