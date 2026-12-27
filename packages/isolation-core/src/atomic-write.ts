import { randomUUID } from "node:crypto"
import { rename, rm, writeFile } from "node:fs/promises"

/** A reader sees the old content or the new one, never a part of either. */
export async function writeFileAtomic(path: string, data: string, mode?: number): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, data, { flag: "wx", ...(mode === undefined ? {} : { mode }) })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}
