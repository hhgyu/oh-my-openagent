// Sidecar entry for `/memfs` (`#omo-memory-memfs-runtime`). The handlers are host-neutral and live in
// memory-core; this entry adapts senpi's deps onto them.

import { runMemfsCommand } from "@oh-my-opencode/memory-core/commands"
import { migrateMemoryHooks } from "@oh-my-opencode/memory-core"

import { memoryHookChecker } from "../worker/spawn-supervisor-support"
import { senpiCommandDeps } from "./core-deps"
import type { MemoryCommandContext, MemoryCommandDeps } from "./types"

export function runMemfs(deps: MemoryCommandDeps, args: string, ctx: MemoryCommandContext): Promise<string> {
  return runMemfsCommand(senpiCommandDeps(deps), args, ctx)
}

export { installHooks } from "@oh-my-opencode/memory-core"

export async function migrateRepoHooks(dir: string): Promise<void> {
  await migrateMemoryHooks(dir, { checker: memoryHookChecker() })
}
