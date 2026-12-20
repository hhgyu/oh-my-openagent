import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const legacyRpcMode = `import { toJsonEvent } from "../json-event.js";
async function shutdown(exitCode = 0, signal) {
    process.exit(exitCode);
}
export function serialize(line) {
    const value = JSON.parse(line);
    return JSON.stringify(value.type === "message_update" ? toJsonEvent(value) : value);
}`

export function bundledEngineCode(bundle: string, pattern: RegExp): string {
  const chunks = join(bundle, "chunks")
  for (const file of readdirSync(chunks)) {
    if (!file.endsWith(".js")) continue
    const match = readFileSync(join(chunks, file), "utf8").match(pattern)
    if (match) return match[0]
  }
  throw new Error(`Installed engine bundle does not contain ${pattern}`)
}
