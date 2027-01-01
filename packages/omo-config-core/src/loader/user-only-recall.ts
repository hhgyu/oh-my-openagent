/**
 * `memory.recall.session_model_fallback` spends the session model's quota on background requests, so only the user's
 * own files decide it, for the root block and every per-agent override. It is read from a merge of those files alone:
 * a project's freeform `[opencode]` block can replace any object above it with `null`, so removing the key from
 * project files would not keep the user's choice.
 */
const KEY = "session_model_fallback"

type Document = Readonly<Record<string, unknown>>

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

/** Where a project file writes the setting, for the diagnostic that tells its author it has no effect. */
export function userOnlyRecallPaths(document: Document, prefix = ""): string[] {
  const inRecall = (owner: unknown, path: string): string[] =>
    record(record(owner)["recall"])[KEY] === undefined ? [] : [`${path}recall.${KEY}`]
  return Object.entries(document).flatMap(([name, value]) => {
    if (!isRecord(value)) return []
    const path = `${prefix}${name}.`
    if (name === "memory") {
      const agents = Object.entries(record(value["agents"]))
      return [...inRecall(value, path), ...agents.flatMap(([id, agent]) => inRecall(agent, `${path}agents.${id}.`))]
    }
    if (name === "profiles") {
      return Object.entries(value).flatMap(([profile, view]) => userOnlyRecallPaths(record(view), `${path}${profile}.`))
    }
    return name.startsWith("[") && name.endsWith("]") ? userOnlyRecallPaths(value, path) : []
  })
}

/** The owner of a `recall` block, its setting replaced by the user's: theirs when they chose, none otherwise. */
function withUserChoice(owner: unknown, user: unknown): unknown {
  const choice = record(record(user)["recall"])[KEY]
  if (choice !== undefined) {
    return { ...record(owner), recall: { ...record(record(owner)["recall"]), [KEY]: choice } }
  }
  if (!isRecord(owner) || !isRecord(owner["recall"])) return owner
  const { [KEY]: _project, ...recall } = owner["recall"]
  return { ...owner, recall }
}

/** The resolved view of every layer, its setting taken from the resolved view of the user's layers. */
export function withUserRecallChoice(view: Document, userView: Document): Record<string, unknown> {
  const userMemory = record(userView["memory"])
  const userAgents = record(userMemory["agents"])
  const memory = withUserChoice(view["memory"], userMemory)
  if (memory === undefined && Object.keys(userAgents).length === 0) return { ...view }
  const viewAgents = record(record(memory)["agents"])
  const agents = Object.fromEntries(
    [...new Set([...Object.keys(viewAgents), ...Object.keys(userAgents)])]
      .map((id) => [id, withUserChoice(viewAgents[id], userAgents[id])] as const)
      .filter(([, agent]) => agent !== undefined),
  )
  if (Object.keys(agents).length === 0) return memory === undefined ? { ...view } : { ...view, memory }
  return { ...view, memory: { ...record(memory), agents } }
}
