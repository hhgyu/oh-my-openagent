import { realpathSync } from "@oh-my-opencode/memory-core/fs"
import { adoptedEngineTrust, buildTrustLaunchEnvironment } from "@code-yeongyu/senpi/engine-trust"

// The engine removes its trust marker from process.env once it adopts a generation. Without it the child imports
// trust again and writes ~/.omo/engine-trust, which the sandbox refuses (#17681). Nothing may be merged after this.
// Only this executable is known to adopt it and restore the original TLS variables: another engine (`SENPI_BIN`) would
// keep the replaced ones, so it gets the environment as it is.
export function withAdoptedEngineTrust(env: NodeJS.ProcessEnv, command: string): NodeJS.ProcessEnv {
  const marker = isRunningExecutable(command) ? adoptedEngineTrust() : undefined
  return marker === undefined
    ? env
    : buildTrustLaunchEnvironment(env, { marker, hop: false, platform: process.platform })
}

function isRunningExecutable(command: string): boolean {
  if (command === process.execPath) return true
  try {
    return realpathSync.native(command) === realpathSync.native(process.execPath)
  } catch {
    // A command that does not resolve is not this executable.
    return false
  }
}
