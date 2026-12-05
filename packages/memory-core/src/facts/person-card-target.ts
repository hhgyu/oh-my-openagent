import { join } from "node:path"

import { readFile } from "../fs/resilient"
import { parseMemoryFile, renderMemoryFile } from "../memfs"
import { serializePeopleCard, type PeopleLimits } from "../people"
import { stampReceipt } from "../tools/claim-frontmatter"
import type { FactsPersonReference } from "./extraction"

export async function renderFactsPersonCard(
  repoDir: string,
  path: string,
  person: FactsPersonReference,
  isNew: boolean,
  limits: PeopleLimits,
): Promise<string> {
  const aliases = [...person.aliases]
  if (isNew) {
    const name = person.name.replace(/\s+/g, " ").trim()
    const body = serializePeopleCard({ entries: [{ prefix: "IDENTITY", content: name }] }, limits)
    return renderMemoryFile({ description: `Person - ${name}`, kind: "person", aliases }, `${body}\n`)
  }
  const parsed = parseMemoryFile(await readFile(join(repoDir, path), "utf8"))
  const frontmatter = { ...parsed.frontmatter, aliases }
  return renderMemoryFile(stampReceipt(parsed, frontmatter, parsed.body, undefined), parsed.body)
}
