/**
 * Permission system utilities for OpenCode 1.1.1+.
 * This module only supports the new permission format.
 */

import { withWildcardPermission } from "@oh-my-opencode/omo-config-core"
import { withPatchToolDenied } from "@oh-my-opencode/utils"

export type PermissionValue = "ask" | "allow" | "deny"

export interface PermissionFormat {
  permission: Record<string, PermissionValue>
}

/**
 * Creates tool restrictions that deny specified tools.
 */
export function createAgentToolRestrictions(denyTools: string[], allowTools: string[] = []): PermissionFormat {
  return {
    permission: Object.fromEntries([
      ...denyTools.map((tool) => [tool, "deny" as const]),
      ...allowTools.map((tool) => [tool, "allow" as const]),
    ]),
  }
}

/**
 * Creates tool restrictions that ONLY allow specified tools.
 * All other tools are denied by default using `*: deny` pattern.
 */
export function createAgentToolAllowlist(allowTools: string[]): PermissionFormat {
  return {
    permission: {
      "*": "deny" as const,
      ...Object.fromEntries(allowTools.map((tool) => [tool, "allow" as const])),
    },
  }
}

/**
 * Converts legacy tools format to permission format.
 * For migrating user configs from older versions.
 */
export function migrateToolsToPermission(tools: Record<string, boolean>): Record<string, PermissionValue> {
  const permission: Record<string, PermissionValue> = Object.fromEntries(
    Object.entries(tools).map(([key, value]) => [key, value ? ("allow" as const) : ("deny" as const)]),
  )
  for (const tool of withPatchToolDenied(Object.keys(tools).filter((key) => !tools[key]))) permission[tool] = "deny"
  return permission
}

/**
 * The `session.prompt` tools that repeat a child's denies. The host replaces the session's rules with the tools of
 * every prompt, so each later prompt of the child has to carry them again.
 */
export function deniedPromptTools(tools: Record<string, PermissionValue | boolean> | undefined): Record<string, false> {
  return Object.fromEntries(
    Object.entries(tools ?? {})
      .filter(([, value]) => value === false || value === "deny")
      .map(([tool]) => [tool, false as const]),
  )
}

/**
 * Migrates agent config from legacy tools format to permission format.
 * If config has `tools`, converts to `permission`.
 */
export function migrateAgentConfig(config: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...withWildcardPermission(config) }

  if (result.tools && typeof result.tools === "object") {
    const existingPermission = (result.permission as Record<string, PermissionValue>) || {}
    const migratedPermission = migrateToolsToPermission(result.tools as Record<string, boolean>)
    result.permission = { ...migratedPermission, ...existingPermission }
    delete result.tools
  }

  if (result.permission && typeof result.permission === "object") {
    const perm = { ...(result.permission as Record<string, PermissionValue>) }
    if ("delegate_task" in perm && !("task" in perm)) {
      perm["task"] = perm["delegate_task"]
      delete perm["delegate_task"]
      result.permission = perm
    }
    // The host checks edit, write and apply_patch under "edit" and ignores a "write" rule, which is also
    // how it reads an agent's own `tools` record. A path-scoped edit rule is the user's and stays.
    if (perm["write"] === "deny" && typeof perm["edit"] !== "object") {
      result.permission = { ...perm, edit: "deny" }
    }
  }

  return result
}
