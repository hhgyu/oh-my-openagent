// On Bun this launcher starts the engine with its own runtime options (own-runtime.js), and senpi's CLI re-runs itself
// in a child when it sees any. SENPI_CLI_ISOLATED_CHILD=1 tells it not to, which keeps the memory-sync claim made at
// boot in the process that runs the agent. The marker is true of that one process only, and senpi never clears it, so it
// is never put in an environment: a child that inherited it would pass the boot gate without being isolated.
export const ISOLATED_CHILD_ENV = "SENPI_CLI_ISOLATED_CHILD"

/** Whether the engine started by this launcher stays in its process. An inherited inspector still gets senpi's re-run. */
function keepsOneProcess(env) {
  return process.versions.bun !== undefined && !env.NODE_OPTIONS?.includes("--inspect")
}

/** `env` as senpi's CLI will read it, for the boot gate. */
export function engineView(env) {
  return keepsOneProcess(env) ? { ...env, [ISOLATED_CHILD_ENV]: "1" } : env
}

/**
 * Answers the engine's one read of the marker (requiresIsolatedProcess(), dist/cli.js) from memory. Bun refuses an
 * accessor on process.env, so process.env is wrapped until that read puts it back. Call right before importing the CLI.
 */
export function markEngineForOneRead() {
  const environment = process.env
  if (!keepsOneProcess(environment)) return
  let unread = true
  process.env = new Proxy(environment, {
    get(target, key) {
      if (key !== ISOLATED_CHILD_ENV || !unread) return Reflect.get(target, key)
      unread = false
      process.env = environment
      return "1"
    },
  })
}
