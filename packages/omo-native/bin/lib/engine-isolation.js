import { fileURLToPath } from "node:url"
import { ownRuntimeArgs } from "./own-runtime.js"

// On Bun this launcher starts the engine with its own runtime options (own-runtime.js), and senpi's CLI re-runs itself
// in a child when it sees any. SENPI_CLI_ISOLATED_CHILD=1 tells it not to, which keeps the memory-sync claim made at
// boot in the process that runs the agent. The marker is true of that one process only, and senpi never clears it, so it
// is never put in an environment: a child that inherited it would pass the boot gate without being isolated.
export const ISOLATED_CHILD_ENV = "SENPI_CLI_ISOLATED_CHILD"

/**
 * Runtime options for starting the engine. senpi hands them to the warm-up child of a cold start, which is where the
 * preload among them runs.
 */
export function engineRuntimeArgs() {
  const own = ownRuntimeArgs()
  if (own.length === 0) return own
  return [...own, `--preload=${fileURLToPath(new URL("./engine-preload.js", import.meta.url))}`]
}

/** Whether the engine started by this launcher stays in its process. An inherited inspector still gets senpi's re-run. */
function keepsOneProcess(env) {
  return process.versions.bun !== undefined && !env.NODE_OPTIONS?.includes("--inspect")
}

/** `env` as senpi's CLI will read it, for the boot gate. */
export function engineView(env) {
  return keepsOneProcess(env) ? { ...env, [ISOLATED_CHILD_ENV]: "1" } : env
}

/**
 * Answers this process's reads of the marker from memory. senpi reads it in every copy of its CLI it loads here (the
 * runtime snapshot is imported a second time), and a child's environment is built from the keys, which never hold it.
 * Bun refuses an accessor on process.env, so process.env is wrapped. Call right before importing the CLI.
 */
export function markEngineProcess() {
  if (!keepsOneProcess(process.env)) return
  process.env = new Proxy(process.env, {
    get: (environment, key) => (key === ISOLATED_CHILD_ENV ? "1" : Reflect.get(environment, key)),
    // Without this a write would define the property on the wrapper's terms, not the real environment's.
    set: (environment, key, value) => Reflect.set(environment, key, value),
  })
}
