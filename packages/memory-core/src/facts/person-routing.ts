/**
 * Person routing for facts extraction (IC-7, IC-14, IC-15).
 *
 * Routes person-scoped records to people/<slug>/observations.md ledgers,
 * creating a card with an identity when the person is new and confidently named.
 * Alias matching is case-insensitive, longest-alias-wins, with a
 * lexicographic slug tie-break that is logged. Reinforcement equality is
 * NFKC textual, never semantic. The primary human's aliases route to
 * people/human/observations.md. The whole path is gated by people.enabled.
 */

import { readFile } from "../fs/resilient"
import { join } from "node:path"

import { parseMemoryFile, renderMemoryFile } from "../memfs"
import { stampReceipt } from "../tools/claim-frontmatter"
import {
  parsePeopleCard,
  resolveSlugCollision,
  sanitizePersonSlug,
  serializePeopleCard,
  type ObservationEntry,
  type ObservationSection,
  type PeopleLimits,
} from "../people"
import { factDisplayText, stripReceiptSuffix } from "./display"
import type { FactsExtractionRecord, FactsPersonReference } from "./extraction"
import { factsPersonCardPath, readFactsPeopleIndex, type FactsPeopleIndexEntry } from "./person-index"
import { renderFactsPersonCard } from "./person-card-target"

export interface FactsPeopleRouting {
  readonly enabled: boolean
  readonly maxEntries: number
  readonly maxEntryChars: number
}

export interface FactsAliasTie {
  readonly alias: string
  readonly slugs: readonly string[]
  readonly chosen: string
}

export interface FactsPersonTarget {
  readonly slug: string
  readonly displayName: string
  readonly isNew: boolean
  readonly person?: FactsPersonReference
}

export interface FactsRoutingPlan {
  readonly notes: ReadonlyMap<string, readonly FactsExtractionRecord[]>
  readonly observations: ReadonlyMap<
    string,
    {
      readonly target: FactsPersonTarget
      readonly records: readonly FactsExtractionRecord[]
    }
  >
}

type MutableObservationBucket = {
  target: FactsPersonTarget
  records: FactsExtractionRecord[]
}

export async function planFactsRouting(
  repoDir: string,
  records: readonly FactsExtractionRecord[],
  people: FactsPeopleRouting | undefined,
  onAliasTie?: (tie: FactsAliasTie) => void,
): Promise<FactsRoutingPlan> {
  const notes = new Map<string, FactsExtractionRecord[]>()
  const observations = new Map<string, MutableObservationBucket>()
  const addNote = (record: FactsExtractionRecord): void => {
    const path = `notes/facts/${record.date.slice(0, 7)}.md`
    notes.set(path, [...(notes.get(path) ?? []), record])
  }
  if (people?.enabled !== true || !records.some((record) => record.scope === "person")) {
    for (const record of records) addNote(record)
    return { notes, observations }
  }

  const { index, occupiedSlugs } = await readFactsPeopleIndex(repoDir)
  for (const record of records) {
    if (record.scope !== "person") {
      addNote(record)
      continue
    }
    let slug = resolvePersonSlug(index, record.person, onAliasTie)
    if (slug === undefined) {
      const name = record.person.name.replace(/\s+/g, " ").trim()
      if (name.length > people.maxEntryChars) {
        addNote(record)
        continue
      }
      slug = resolveSlugCollision(sanitizePersonSlug(name), occupiedSlugs)
      occupiedSlugs.add(slug)
      index.push({
        slug,
        displayName: name,
        names: [name],
        readOnly: false,
      })
      observations.set(slug, {
        target: {
          slug,
          displayName: name,
          isNew: true,
          person: { name, aliases: [] },
        },
        records: [],
      })
    }
    const at = index.findIndex((entry) => entry.slug === slug)
    const entry = index[at]
    if (entry === undefined) throw new Error(`Person target lacks index entry: ${slug}`)
    const bucket: MutableObservationBucket = observations.get(slug) ?? {
      target: { slug, displayName: entry.displayName, isNew: false },
      records: [],
    }
    const names = [...entry.names]
    for (const name of [record.person.name, ...record.person.aliases]) {
      const alias = foldAlias(name)
      if (names.some((known) => foldAlias(known) === alias)) continue
      const owned = index.some(
        (other) => other.slug !== slug && other.names.some((known) => foldAlias(known) === alias),
      )
      if (!owned) names.push(name)
    }
    if (names.length !== entry.names.length) {
      index[at] = { ...entry, names }
      if (!entry.readOnly) {
        bucket.target = { ...bucket.target, person: { name: entry.displayName, aliases: names.slice(1) } }
      }
    }
    bucket.records.push(record)
    observations.set(slug, bucket)
  }
  return { notes, observations }
}

export function factsRoutingPaths(plan: FactsRoutingPlan): readonly string[] {
  const paths = [...plan.notes.keys()]
  for (const [slug, bucket] of plan.observations) {
    paths.push(`people/${slug}/observations.md`)
    if (bucket.target.person !== undefined) paths.push(factsPersonCardPath(slug))
  }
  return paths.sort()
}

export async function renderPersonTargets(
  repoDir: string,
  plan: FactsRoutingPlan,
  limits: PeopleLimits,
): Promise<ReadonlyMap<string, string>> {
  const content = new Map<string, string>()
  for (const [slug, bucket] of plan.observations) {
    if (bucket.target.person !== undefined) {
      const path = factsPersonCardPath(slug)
      content.set(path, await renderFactsPersonCard(repoDir, path, bucket.target.person, bucket.target.isNew, limits))
    }
    content.set(
      `people/${slug}/observations.md`,
      await renderExplicitObservations(repoDir, slug, bucket.target.displayName, bucket.records, limits),
    )
  }
  return content
}

export function normalizeObservationText(text: string): string {
  const collapsed = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()
  const uncommented = collapsed.replace(/<!--[\s\S]*?-->\s*$/, "").trim()
  return uncommented.replace(/[\p{P}]+$/u, "").trim()
}

async function renderExplicitObservations(
  repoDir: string,
  slug: string,
  displayName: string,
  records: readonly FactsExtractionRecord[],
  limits: PeopleLimits,
): Promise<string> {
  const path = join(repoDir, "people", slug, "observations.md")
  const existing = await readFile(path, "utf8").catch(() => undefined)
  const parsed =
    existing === undefined
      ? { frontmatter: { description: `Observations - ${displayName}` }, body: "" }
      : parseMemoryFile(existing)
  const { card } = parsePeopleCard(parsed.body, limits)
  const groups: { section: ObservationSection; entries: ObservationEntry[] }[] = (card.observations ?? []).map(
    (group) => ({ section: group.section, entries: [...group.entries] }),
  )
  let explicit = groups.find((group) => group.section === "Explicit")
  if (explicit === undefined) {
    explicit = { section: "Explicit", entries: [] }
    groups.unshift(explicit)
  }
  for (const record of records) {
    const content = factDisplayText(record)
    const normalized = normalizeObservationText(stripReceiptSuffix(record.text))
    const at = explicit.entries.findIndex(
      (entry) => normalizeObservationText(stripReceiptSuffix(entry.content)) === normalized,
    )
    if (at === -1) {
      explicit.entries.push({ date: record.date, content })
      continue
    }
    const found = explicit.entries[at]!
    const refreshed = record.receipt === undefined ? found.content : content
    explicit.entries[at] = { ...found, content: refreshed, date: record.date, n: (found.n ?? 1) + 1 }
  }
  const body = `${serializePeopleCard({ entries: card.entries, observations: groups }, limits)}\n`
  // Same header rule as every writer and the commit hook: a legacy user header is dropped, a user record becomes mixed.
  const frontmatter =
    existing === undefined ? parsed.frontmatter : stampReceipt(parsed, parsed.frontmatter, body, undefined)
  return renderMemoryFile(frontmatter, body)
}

function resolvePersonSlug(
  index: readonly FactsPeopleIndexEntry[],
  person: FactsPersonReference,
  onAliasTie?: (tie: FactsAliasTie) => void,
): string | undefined {
  const inputs = [person.name, ...person.aliases].map(foldAlias)
  const matches = new Map<string, { length: number; alias: string }>()
  for (const entry of index) {
    for (const name of entry.names) {
      const normalized = foldAlias(name)
      if (!inputs.includes(normalized)) continue
      const current = matches.get(entry.slug)
      if (current === undefined || normalized.length > current.length) {
        matches.set(entry.slug, { length: normalized.length, alias: name })
      }
    }
  }
  if (matches.size === 0) return undefined
  const longest = Math.max(...[...matches.values()].map((match) => match.length))
  const winners = [...matches.entries()].filter(([, match]) => match.length === longest)
  const slugs = winners.map(([slug]) => slug).sort()
  const chosen = slugs[0]!
  if (slugs.length > 1) {
    const alias = winners.find(([slug]) => slug === chosen)?.[1].alias ?? ""
    onAliasTie?.({ alias, slugs, chosen })
  }
  return chosen
}

function foldAlias(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()
}
