import { readFile, readdir } from "../fs/resilient"
import { join } from "node:path"

import { parseMemoryFile } from "../memfs"

export interface FactsPeopleIndexEntry {
  readonly slug: string
  readonly displayName: string
  readonly names: readonly string[]
  readonly readOnly: boolean
}

export function factsPersonCardPath(slug: string): string {
  return slug === "human" ? "system/human.md" : `people/${slug}/card.md`
}

export async function readFactsPeopleIndex(
  repoDir: string,
): Promise<{ readonly index: FactsPeopleIndexEntry[]; readonly occupiedSlugs: Set<string> }> {
  const index: FactsPeopleIndexEntry[] = []
  const occupiedSlugs = new Set(["human"])
  const human = await readCardFrontmatter(join(repoDir, factsPersonCardPath("human")))
  if (human !== undefined) {
    index.push({
      slug: "human",
      displayName: displayNameOf(human.description, "human"),
      names: namesOf(human, "human"),
      readOnly: human.readOnly,
    })
  }
  const entries = await readdir(join(repoDir, "people"), { withFileTypes: true }).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  })
  for (const entry of entries) {
    occupiedSlugs.add(entry.name.toLowerCase())
    if (!entry.isDirectory() || entry.name === "human") continue
    const card = await readCardFrontmatter(join(repoDir, factsPersonCardPath(entry.name)))
    if (card === undefined) continue
    index.push({
      slug: entry.name,
      displayName: displayNameOf(card.description, entry.name),
      names: namesOf(card, entry.name),
      readOnly: card.readOnly,
    })
  }
  return { index, occupiedSlugs }
}

async function readCardFrontmatter(
  path: string,
): Promise<
  { readonly description: string; readonly aliases: readonly string[]; readonly readOnly: boolean } | undefined
> {
  const raw = await readFile(path, "utf8").catch(() => undefined)
  if (raw === undefined) return undefined
  try {
    const parsed = parseMemoryFile(raw)
    return {
      description: parsed.frontmatter.description,
      aliases: parsed.frontmatter.aliases ?? [],
      readOnly: parsed.frontmatter.read_only === "true",
    }
  } catch {
    return undefined
  }
}

function namesOf(
  card: { readonly description: string; readonly aliases: readonly string[] },
  fallback: string,
): readonly string[] {
  return [displayNameOf(card.description, fallback), ...card.aliases]
}

function displayNameOf(description: string, fallback: string): string {
  return description.replace(/^Person\s*-\s*/i, "").trim() || fallback
}
