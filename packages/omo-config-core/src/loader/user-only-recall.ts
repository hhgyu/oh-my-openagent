/**
 * `memory.recall.session_model_fallback` spends the session model's quota on background requests, so only the user's
 * own files may set it: a project's file is read without it, in the shared base, in every harness block and profile,
 * and in the per-agent overrides.
 */
const KEY = "session_model_fallback"

type Document = Readonly<Record<string, unknown>>
type Rewrite = (value: Document, path: string) => Record<string, unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function rewriteRecords(document: Document, prefix: string, pick: (name: string) => Rewrite | undefined) {
  return Object.fromEntries(
    Object.entries(document).map(([name, value]) => {
      const rewrite = pick(name)
      return [name, rewrite && isRecord(value) ? rewrite(value, `${prefix}${name}.`) : value]
    }),
  )
}

export function dropUserOnlyRecall(document: Document): {
  readonly document: Record<string, unknown>
  readonly dropped: readonly string[]
} {
  const dropped: string[] = []
  const recall: Rewrite = (value, path) => {
    const { [KEY]: own, ...kept } = value
    if (own !== undefined) dropped.push(`${path}${KEY}`)
    return kept
  }
  const agent: Rewrite = (value, path) =>
    rewriteRecords(value, path, (name) => (name === "recall" ? recall : undefined))
  const agents: Rewrite = (value, path) => rewriteRecords(value, path, () => agent)
  const memory: Rewrite = (value, path) =>
    rewriteRecords(value, path, (name) => (name === "recall" ? recall : name === "agents" ? agents : undefined))
  const profiles: Rewrite = (value, path) => rewriteRecords(value, path, () => view)
  const view: Rewrite = (value, path) =>
    rewriteRecords(value, path, (name) => {
      if (name === "memory") return memory
      if (name === "profiles") return profiles
      return name.startsWith("[") && name.endsWith("]") ? view : undefined
    })
  return { document: view(document, ""), dropped }
}
