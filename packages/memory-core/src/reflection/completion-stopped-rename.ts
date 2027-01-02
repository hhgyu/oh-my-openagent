import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"
import { PROVENANCE_FRONTMATTER_KEY } from "../memfs/frontmatter-keys"
import { repointLinks } from "./link-rewrite"

const WRITER_HEADER = new RegExp(`^${PROVENANCE_FRONTMATTER_KEY}:.*\\r?\\n`, "m")

/** The note without the header line the memory writers add themselves. */
function unstamped(content: string): string {
  const body = FRONTMATTER_RE.exec(content)?.[2]
  if (body === undefined) return content
  return content.slice(0, content.length - body.length).replace(WRITER_HEADER, "") + body
}

/** A note the run changed or made that links to the new name of the moved note. */
export interface Repointed {
  readonly path: string
  readonly before: string | undefined
  readonly after: string
}

/**
 * Whether a rename that cannot happen, because the old note has to stay, can be undone as a whole without losing
 * anything: the new note, and every note the run pointed at the new name, equals its old self as a whole, as it was
 * or with its links rewritten for this one rename. Otherwise both names stay.
 */
export function undoesWithoutLoss(
  from: { readonly path: string; readonly text: string },
  to: { readonly path: string; readonly text: string },
  repointed: readonly Repointed[],
  live: ReadonlySet<string>,
): boolean {
  const targets = { live, removed: new Map([[from.path, { kind: "moved", path: to.path } as const]]) }
  const onlyRenamed = (path: string, before: string, after: string, movedFrom?: string): boolean => {
    const old = unstamped(before)
    const now = unstamped(after)
    return now === old || now === repointLinks(path, old, targets, movedFrom)
  }
  return (
    onlyRenamed(to.path, from.text, to.text, from.path) &&
    repointed.every(({ path, before, after }) => before !== undefined && onlyRenamed(path, before, after))
  )
}
