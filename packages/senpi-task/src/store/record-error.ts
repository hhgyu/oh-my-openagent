import { basename } from "node:path"

// Only application-authored diagnostics may supply prose for a persisted task failure.
export class RecordDiagnostic extends Error {}

// Only exhausted Windows rename holds use the spawn-bookkeeping fallback classification.
export class TaskRecordWriteError extends Error {
  constructor(readonly failure: unknown) {
    super(describeRecordError(failure), { cause: failure })
    this.name = "TaskRecordWriteError"
  }
}

export function describeRecordError(error: unknown): string {
  if (error instanceof TaskRecordWriteError) return error.message
  if (error instanceof RecordDiagnostic) return `Error: ${sanitizeMessage(error.message)}`
  if (!(error instanceof Error)) return "Unknown record error"
  const code =
    "code" in error && typeof error.code === "string" && /^E[A-Z]{2,20}$/.test(error.code) ? error.code : "Error"
  const errno = "errno" in error && Number.isSafeInteger(error.errno) ? ` errno=${String(error.errno)}` : ""
  const path =
    "path" in error && typeof error.path === "string" ? ` file=${basename(error.path.replaceAll("\\", "/"))}` : ""
  return `${code}${errno}${path}`
}

function sanitizeMessage(message: string): string {
  const safe = message.replace(
    /((?:token|password|secret|authorization|api[_-]?key)["']?\s*[:=]\s*|\bbearer\s+)[\s\S]*/i,
    "$1[REDACTED]",
  )
  const quoted = safe.replace(
    /(['"`])((?:[A-Za-z]:[\\/]|\/)[^'"`]*)\1/g,
    (_, quote: string, path: string) => `${quote}${leaf(path)}${quote}`,
  )
  return quoted.replace(/(?<![\w.-])(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>]+/g, leaf)
}

function leaf(path: string): string {
  return basename(path.replaceAll("\\", "/"))
}
