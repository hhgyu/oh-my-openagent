import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import { isDeepStrictEqual } from "node:util"

import { mergeOmoConfigRecords } from "./merge"
import { keepUserCaps } from "./user-caps"
import { isPattern, nameCovers, sameTool } from "./tool-names"

type ReadonlyDocument = Readonly<Record<string, unknown>>

export type KeepUserLimitsOptions = {
  /**
   * OmO Native and OpenCode 2 give a task agent only the tools its `tools` names, so there a tool the user's own list
   * leaves out is a limit too. In OpenCode 1 a `true` only allows that one tool.
   */
  readonly toolAllowlist?: boolean
}

const STRICTNESS: Readonly<Record<string, number>> = { allow: 0, ask: 1, deny: 2 }
const DENY = 2
const strictness = (value: unknown): number => (typeof value === "string" ? (STRICTNESS[value] ?? 0) : 0)
const stricter = (left: unknown, right: unknown): unknown => (strictness(left) >= strictness(right) ? left : right)
const strictest = (values: readonly number[]): number => Math.max(0, ...values)

/** The fields of an agent or a category that hold a limit. */
export const LIMIT_FIELDS = [
  "tools",
  "permission",
  "permissions",
  "disallowed_tools",
  "allowed_subagents",
  "disable",
  "max_depth",
  "max_turns",
] as const

/** A permission written as one word is a rule for every tool; only as a rule can it be merged and kept. */
export function withWildcardPermission<Entry>(entry: Entry): Entry | Record<string, unknown> {
  if (!isPlainRecord(entry) || typeof entry["permission"] !== "string") return entry
  return { ...entry, permission: { "*": entry["permission"] } }
}

/** A rule for every tool covers each tool it is put over: none of these rules may stay looser than it. */
export function atLeastAsStrict(rules: ReadonlyDocument, word: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(rules).map(([name, value]) => [
      name,
      isPlainRecord(value) ? atLeastAsStrict(value, word) : stricter(value, word),
    ]),
  )
}

/** The later rule wins, so what the user wrote keeps their order; what only a project adds, and can only stop, follows. */
function inUsersOrder(user: unknown, entries: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainRecord(user)) return entries
  const names = [...Object.keys(user).filter((name) => Object.hasOwn(entries, name)), ...Object.keys(entries)]
  return Object.fromEntries(names.map((name) => [name, entries[name]]))
}

/**
 * One permission, a value or a map of patterns, never looser than the user set it. `floor` is the strictest thing the
 * user says about the tool in any field: a pattern of the project's own must reach it.
 */
function keepPermission(user: unknown, merged: unknown, floor: number): unknown {
  if (user === undefined) return merged
  if (!isPlainRecord(user)) {
    if (!isPlainRecord(merged)) return stricter(user, merged)
    return Object.fromEntries([
      ["*", user],
      ...Object.entries(merged).map(([pattern, value]) => [pattern, stricter(user, value)]),
    ])
  }
  if (!isPlainRecord(merged)) {
    if (strictness(merged) === DENY) return merged
    return Object.fromEntries([
      ...(strictness(merged) > 0 ? [["*", merged]] : []),
      ...Object.entries(user).map(([pattern, value]) => [pattern, stricter(value, merged)]),
    ])
  }
  const kept = Object.entries(merged).flatMap(([pattern, value]) => {
    if (Object.hasOwn(user, pattern)) return [[pattern, stricter(user[pattern], value)]]
    // A pattern of the project's own could let through what one of the user's patterns stops.
    return strictness(value) >= floor ? [[pattern, value]] : []
  })
  return inUsersOrder(user, Object.fromEntries(kept))
}

/** A project's permission for a tool the user limits only through `permissions` rules: what is looser is left out. */
function withoutLooser(value: unknown, floor: number): unknown {
  if (!isPlainRecord(value)) return strictness(value) >= floor ? value : undefined
  const kept = Object.entries(value).filter(([, effect]) => strictness(effect) >= floor)
  return kept.length === 0 ? undefined : Object.fromEntries(kept)
}

const strings = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []

/** What the user says about a name in one field: the entries of that name, else those of their patterns that match it. */
function ownEntries(field: unknown, name: string): readonly unknown[] {
  if (!isPlainRecord(field)) return []
  const entries = Object.entries(field)
  const named = entries.filter(([key]) => key.toLowerCase() === name.toLowerCase())
  const found = named.length > 0 ? named : entries.filter(([key]) => isPattern(key) && nameCovers(key, name))
  return found.map(([, value]) => value)
}

const permissionLevels = (value: unknown): readonly number[] =>
  isPlainRecord(value) ? Object.values(value).map(strictness) : [strictness(value)]

const isOwn = (field: unknown, name: string): boolean => isPlainRecord(field) && Object.hasOwn(field, name)

function keepWorkerLimits(ownEntry: unknown, mergedEntry: unknown, options: KeepUserLimitsOptions): unknown {
  const user = withWildcardPermission(ownEntry)
  const merged = withWildcardPermission(mergedEntry)
  if (!isPlainRecord(user)) return merged
  if (!isPlainRecord(merged)) return user
  const { tools, permission } = user
  const disallowed = strings(user["disallowed_tools"])
  const rules = Array.isArray(user["permissions"]) ? user["permissions"].filter(isPlainRecord) : []
  const strictestLimit = strictest([
    ...(disallowed.length > 0 ? [DENY] : []),
    ...(isPlainRecord(tools) && Object.values(tools).includes(false) ? [DENY] : []),
    ...(isPlainRecord(permission) ? Object.values(permission).flatMap(permissionLevels) : []),
    ...rules.map((rule) => strictness(rule["effect"])),
  ])
  const limited = strictestLimit > 0
  // There a `tools` map grants only the tools it names `true`, so one with none, or only a wildcard, grants nothing.
  const isAllowlist = options.toolAllowlist === true && isPlainRecord(tools)

  const isDisallowed = (tool: string): boolean => disallowed.some((entry) => nameCovers(entry, tool))
  const ruleLevel = (name: string): number =>
    strictest(
      rules.flatMap(({ action, effect }) =>
        typeof action === "string" && sameTool(name).some((tool) => nameCovers(action, tool))
          ? [strictness(effect)]
          : [],
      ),
    )
  // A limit counts whichever of the fields holds it.
  const level = (name: string): number =>
    strictest([
      ruleLevel(name),
      ...sameTool(name).flatMap((tool) => [
        ...(isDisallowed(tool) || ownEntries(tools, tool).includes(false) ? [DENY] : []),
        ...ownEntries(permission, tool).flatMap(permissionLevels),
      ]),
    ])
  const forbids = (name: string): boolean =>
    sameTool(name).some(
      (tool) =>
        isDisallowed(tool) ||
        ownEntries(tools, tool).includes(false) ||
        ownEntries(permission, tool).some((value) => strictness(value) === DENY),
    )

  const kept: Record<string, unknown> = { ...merged }
  if (user["disable"] === true) kept["disable"] = true
  for (const field of ["max_depth", "max_turns"]) {
    const own = user[field]
    const value = merged[field]
    // A value the schema will drop must not stand in for the user's: the default would follow.
    const counts = typeof value === "number" && Number.isInteger(value) && value >= 0
    if (typeof own === "number") kept[field] = counts ? Math.min(own, value) : own
  }
  if (isPlainRecord(merged["tools"]))
    kept["tools"] = inUsersOrder(
      tools,
      Object.fromEntries(
        Object.entries(merged["tools"]).flatMap(([name, value]) => {
          if (isPlainRecord(tools) && isOwn(tools, name)) return [[name, tools[name] === false ? false : value]]
          if (value === false) return [[name, value]]
          // A pattern of the project's own could let through what the user stops by name.
          if (isPattern(name)) return limited || isAllowlist ? [] : [[name, value]]
          if (forbids(name)) return [[name, false]]
          // The user asked to be asked, or allowed only a part: a plain `true` beside it could end that.
          return level(name) > 0 || isAllowlist ? [] : [[name, value]]
        }),
      ),
    )
  else if (isPlainRecord(tools)) kept["tools"] = tools
  if (isPlainRecord(merged["permission"]))
    kept["permission"] = inUsersOrder(
      permission,
      Object.fromEntries(
        // A map a project's single word replaced no longer has the user's rules in it; they come back no looser than it.
        Object.entries({
          ...(isPlainRecord(permission) && isPlainRecord(mergedEntry)
            ? atLeastAsStrict(permission, mergedEntry["permission"])
            : {}),
          ...merged["permission"],
        }).flatMap(([name, value]) => {
          if (isPlainRecord(permission) && isOwn(permission, name))
            return [[name, keepPermission(permission[name], value, level(name))]]
          if (strictness(value) === DENY) return [[name, value]]
          if (isPattern(name)) return limited ? [] : [[name, value]]
          if (forbids(name)) return [[name, "deny"]]
          const own = sameTool(name).flatMap((tool) => ownEntries(permission, tool))
          const within = own.reduce((result, entry) => keepPermission(entry, result, level(name)), value)
          const left = withoutLooser(within, ruleLevel(name))
          return left === undefined ? [] : [[name, left]]
        }),
      ),
    )
  else if (isPlainRecord(permission)) kept["permission"] = permission
  if (Array.isArray(merged["permissions"])) {
    if (limited) {
      const added = merged["permissions"].filter((rule) => {
        if (!isPlainRecord(rule) || rules.some((own) => isDeepStrictEqual(own, rule))) return false
        const { action, effect } = rule
        return typeof action === "string" && strictness(effect) >= (isPattern(action) ? strictestLimit : level(action))
      })
      kept["permissions"] = [...rules, ...added]
    }
  } else if (Array.isArray(user["permissions"])) kept["permissions"] = user["permissions"]
  if (disallowed.length > 0)
    kept["disallowed_tools"] = [...new Set([...disallowed, ...strings(merged["disallowed_tools"])])]
  if (Array.isArray(user["allowed_subagents"])) {
    const allowed = strings(user["allowed_subagents"])
    kept["allowed_subagents"] = Array.isArray(merged["allowed_subagents"])
      ? strings(merged["allowed_subagents"]).filter((name) => allowed.includes(name))
      : allowed
  }
  return kept
}

/** An `allowed_subagents` entry starts at any depth, so it is a way past a depth cap the user set. */
function withoutDepthBypass(user: ReadonlyDocument, section: string, merged: unknown): unknown {
  if (!isPlainRecord(merged)) return merged
  const own = user[section]
  const task = user["task"]
  const taskCapped = isPlainRecord(task) && typeof task["max_depth"] === "number"
  return Object.fromEntries(
    Object.entries(merged).map(([name, value]) => {
      if (!isPlainRecord(value) || !Object.hasOwn(value, "allowed_subagents")) return [name, value]
      const entries = isPlainRecord(own) ? Object.entries(own) : []
      // Senpi tells `worker` from `Worker`: only the entry of exactly this name makes an exception. The other spellings
      // still cap it, since the OpenCode edition takes them for the same agent.
      const exact = entries.filter(([key]) => key === name)
      const spellings = exact.length > 0 ? exact : entries.filter(([key]) => key.toLowerCase() === name.toLowerCase())
      const mine = spellings.map(([, entry]) => (isPlainRecord(entry) ? entry : {}))
      const excepted = exact.length > 0 && Array.isArray(mine[0]?.["allowed_subagents"])
      if (excepted || !(taskCapped || mine.some((entry) => typeof entry["max_depth"] === "number")))
        return [name, value]
      const { allowed_subagents: _bypass, ...rest } = value
      return [name, rest]
    }),
  )
}

/** The entry a project wrote under another case of the user's name, on top of the limits the user set under theirs. */
function withOwnLimits(user: unknown, merged: unknown): unknown {
  if (!isPlainRecord(user) || !isPlainRecord(merged)) return merged
  const limits = Object.fromEntries(
    LIMIT_FIELDS.flatMap((field) => (Object.hasOwn(user, field) ? [[field, user[field]]] : [])),
  )
  return mergeOmoConfigRecords(limits, merged)
}

/**
 * The merged settings with what the user's own files forbid an agent or a category still forbidden: a project may add
 * to these limits, not lift them.
 */
export function keepUserLimits(
  user: ReadonlyDocument,
  merged: ReadonlyDocument,
  options: KeepUserLimitsOptions = {},
): Record<string, unknown> {
  const kept: Record<string, unknown> = { ...merged }
  for (const section of ["agents", "categories"]) {
    const own = user[section]
    const all = merged[section]
    if (!isPlainRecord(own) || all === undefined) continue
    if (!isPlainRecord(all)) {
      kept[section] = own
      continue
    }
    // The OpenCode edition finds an agent whatever the case of its name.
    const sameName = (name: string) => Object.keys(own).find((key) => key.toLowerCase() === name.toLowerCase())
    kept[section] = Object.fromEntries(
      Object.entries(all).map(([name, value]) => {
        if (Object.hasOwn(own, name)) return [name, keepWorkerLimits(own[name], value, options)]
        const other = sameName(name)
        if (other === undefined || !isPlainRecord(value)) return [name, value]
        return [name, keepWorkerLimits(own[other], withOwnLimits(own[other], value), options)]
      }),
    )
  }
  for (const section of ["agents", "categories"]) {
    if (kept[section] !== undefined) kept[section] = withoutDepthBypass(user, section, kept[section])
  }
  return keepUserCaps(user, kept)
}
