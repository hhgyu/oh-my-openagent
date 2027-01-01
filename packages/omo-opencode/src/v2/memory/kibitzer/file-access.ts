// What the Kibitzer child may read, derived from its parent session. OpenCode's own `read` and `grep`
// serve the child, so the limit is the child's session rules: everything denied, then the omo tools,
// then the parent's `read` and `grep` rules in their order (agent first, session last). A background
// child cannot be asked, so `ask` becomes `deny`. A parent that cannot be read, or that works where
// memory, sign-ins or the host's data lie, gives no file rules at all: `grep` takes a pattern as its
// permission resource, so such a folder cannot be carved out of it.

import { dirname, join, resolve } from "node:path"
import { KIBITZER_SIDECAR_TOOL_NAMES } from "@oh-my-opencode/memory-core/recall-sidecar"
import { containsPath } from "@oh-my-opencode/utils"
import type { AgentDomain } from "@opencode/plugin/promise/agent"
import type { MemoryEnv } from "../config"
import type { SessionRule } from "../../host/child-parking"

const FILE_ACTIONS = ["read", "grep"] as const

/** Deny everything, then allow the tools omo itself serves; file rules are appended per child. */
export const KIBITZER_PERMISSIONS: readonly SessionRule[] = Object.freeze([
  { action: "*", resource: "*", effect: "deny" },
  ...KIBITZER_SIDECAR_TOOL_NAMES.filter((name) => !(FILE_ACTIONS as readonly string[]).includes(name)).map(
    (action): SessionRule => ({ action, resource: "*", effect: "allow" }),
  ),
])

export interface KibitzerChildAccess {
  /** Whether the child can use `read` or `grep` at all; the envelope then names them. */
  readonly fileAccess: boolean
  readonly permissions: readonly SessionRule[]
}

export const NO_FILE_ACCESS: KibitzerChildAccess = Object.freeze({
  fileAccess: false,
  permissions: KIBITZER_PERMISSIONS,
})

export const isFileAction = (action: string): boolean => (FILE_ACTIONS as readonly string[]).includes(action)

export const sameAccess = (left: KibitzerChildAccess, right: KibitzerChildAccess): boolean =>
  JSON.stringify(left) === JSON.stringify(right)

export interface ParentSessionPort {
  get(input: { sessionID: string }): Promise<{
    readonly model?: { readonly providerID: string; readonly id: string }
    readonly agent?: string
    readonly location: { readonly directory: string }
    readonly permissions?: readonly SessionRule[]
  }>
}

export interface KibitzerAccessInput {
  readonly session: ParentSessionPort
  readonly agents: Pick<AgentDomain, "get">
  readonly sessionID: string
  /** The agent of the parent's newest model request, for a session that records none. */
  readonly requestAgent: string | undefined
  readonly directory: string
  readonly closedRoots: readonly string[]
}

const HOST_PATTERN_FLAGS = process.platform === "win32" ? "si" : "s"

/** The host's wildcard rule: `*` and `?` match, a trailing ` *` is optional, letter case counts except on Windows. */
const matchesAction = (pattern: string, action: string): boolean => {
  const source = pattern
    .replaceAll(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".")
    .replace(/ \.\*$/, "( .*)?")
  return new RegExp(`^${source}$`, HOST_PATTERN_FLAGS).test(action)
}

function fileRules(parent: readonly SessionRule[]): SessionRule[] {
  return FILE_ACTIONS.flatMap((action) =>
    parent
      .filter((rule) => matchesAction(rule.action, action))
      .map((rule): SessionRule => ({
        action,
        resource: rule.resource,
        effect: rule.effect === "allow" ? "allow" : "deny",
      })),
  )
}

/** An `allow` that no later deny of every resource takes back. */
function grantsAnything(rules: readonly SessionRule[]): boolean {
  return FILE_ACTIONS.some((action) => {
    const own = rules.filter((rule) => rule.action === action)
    const lastBlanketDeny = own.findLastIndex((rule) => rule.effect === "deny" && rule.resource === "*")
    return own.slice(lastBlanketDeny + 1).some((rule) => rule.effect === "allow")
  })
}

export function kibitzerClosedRoots(memoryRoot: string, env: MemoryEnv, home: string): readonly string[] {
  const data = env["XDG_DATA_HOME"] || join(home, ".local", "share")
  const config = env["XDG_CONFIG_HOME"] || join(home, ".config")
  const override = env["OPENCODE_CONFIG_DIR"]
  return [
    memoryRoot,
    join(home, ".omo"),
    join(data, "opencode"),
    join(config, "opencode"),
    ...(override ? [override] : []),
  ].map((root) => resolve(root))
}

export const memoryRootOf = (identityRoot: string): string => dirname(dirname(identityRoot))

export async function resolveKibitzerAccess(input: KibitzerAccessInput): Promise<KibitzerChildAccess> {
  const parent = await input.session.get({ sessionID: input.sessionID })
  const agentID = parent.agent ?? input.requestAgent
  const directory = resolve(parent.location.directory)
  const overlaps = input.closedRoots.some((root) => containsPath(root, directory) || containsPath(directory, root))
  if (agentID === undefined || directory !== resolve(input.directory) || overlaps) return NO_FILE_ACCESS
  const agent = await input.agents.get({
    agentID: agentID as Parameters<AgentDomain["get"]>[0]["agentID"],
    location: { directory },
  })
  const rules = fileRules([...agent.data.permissions, ...(parent.permissions ?? [])])
  if (!grantsAnything(rules)) return NO_FILE_ACCESS
  return { fileAccess: true, permissions: [...KIBITZER_PERMISSIONS, ...rules] }
}
