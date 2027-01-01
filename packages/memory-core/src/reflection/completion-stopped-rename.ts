import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"

const body = (content: string): string => FRONTMATTER_RE.exec(content)?.[2] ?? content
const lines = (content: string): string[] =>
  body(content)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
const stem = (path: string): string => path.replace(/\.md$/, "")

/** A note the run changed or made that links to the new name of the moved note. */
export interface Repointed {
  readonly path: string
  readonly before: string | undefined
  readonly after: string
}

/**
 * Whether a rename that cannot happen, because the old note has to stay, can be undone as a whole without losing
 * anything: the new note holds no line the old one lacks, and every note the run pointed at the new name changed
 * nothing but that name. Otherwise both names stay.
 */
export function undoesWithoutLoss(
  from: { readonly path: string; readonly text: string },
  to: { readonly path: string; readonly text: string },
  repointed: readonly Repointed[],
): boolean {
  const old = new Set(lines(from.text))
  if (!lines(to.text).every((line) => old.has(line))) return false
  return repointed.every(
    ({ before, after }) =>
      before !== undefined && body(after).replaceAll(stem(to.path), stem(from.path)) === body(before),
  )
}
