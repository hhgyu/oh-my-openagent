// Redacts sensitive tokens from error messages to prevent credential exposure
// Follows same patterns as env-cleaner.ts for consistency

const SENSITIVE_PATTERNS: RegExp[] = [
  // API keys and tokens in common formats
  /[a-zA-Z0-9_-]*(?:api[_-]?key|apikey)["\s]*[:=]["\s]*([a-zA-Z0-9_-]{16,})/gi,
  /[a-zA-Z0-9_-]*(?:auth[_-]?token|authtoken)["\s]*[:=]["\s]*([a-zA-Z0-9_-]{16,})/gi,
  /[a-zA-Z0-9_-]*(?:access[_-]?token|accesstoken)["\s]*[:=]["\s]*([a-zA-Z0-9_-]{16,})/gi,
  /[a-zA-Z0-9_-]*(?:secret)["\s]*[:=]["\s]*([a-zA-Z0-9_-]{16,})/gi,
  /[a-zA-Z0-9_-]*(?:password)["\s]*[:=]["\s]*([a-zA-Z0-9_-]{8,})/gi,

  // Bearer tokens
  /bearer\s+([a-zA-Z0-9_-]{20,})/gi,

  // Common token prefixes
  /sk-[a-zA-Z0-9]{20,}/g, // OpenAI-style secret keys
  /gh[pousr]_[a-zA-Z0-9]{20,}/gi, // GitHub tokens
  /glpat-[a-zA-Z0-9_-]{20,}/gi, // GitLab tokens
  /xox[baprs]-[a-zA-Z0-9-]{10,}/gi, // Slack tokens
  /[A-Za-z0-9_]{20,}-[A-Za-z0-9_]{10,}-[A-Za-z0-9_]{10,}/g, // Common JWT-like patterns
]

const REDACTION_MARKER = "[REDACTED]"
const HTTP_CREDENTIAL_FIELD = "(?:credential|key|password|secret|token)"
const SENSITIVE_QUERY_KEY = new RegExp(`${HTTP_CREDENTIAL_FIELD}|^auth(?:orization)?$`, "i")
const SENSITIVE_HTTP_HEADER = `(?:[a-z0-9_-]*${HTTP_CREDENTIAL_FIELD}[a-z0-9_-]*|auth|(?:proxy-)?authorization|(?:set-)?cookie)`

/**
 * Redacts sensitive tokens from a string.
 * Used for error messages that may contain command-line arguments or environment info.
 */
export function redactSensitiveData(input: string): string {
  let result = input

  for (const pattern of SENSITIVE_PATTERNS) {
    result = result.replace(pattern, REDACTION_MARKER)
  }

  return result
}

export function redactHttpUrl(urlStr: string): string {
  try {
    const u = new URL(urlStr)
    u.username = ""
    u.password = ""
    for (const key of u.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEY.test(key)) {
        u.searchParams.set(key, "***REDACTED***")
      }
    }
    return u.toString()
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return "[REDACTED URL]"
  }
}

export function redactHttpErrorMessage(message: string): string {
  const messageWithRedactedHeaders = message
    .replace(/https?:\/\/[^\s"'<>)}\]]+/g, redactHttpUrl)
    .replace(new RegExp(`^([ \\t]*${SENSITIVE_HTTP_HEADER}[ \\t]*:[ \\t]*)[^\\r\\n]+`, "gim"), "$1[REDACTED]")
    .replace(/(\b(?:set-)?cookie[ \t]*:[ \t]*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(new RegExp(`("${SENSITIVE_HTTP_HEADER}"\\s*:\\s*")([^"]*)(")`, "gi"), "$1[REDACTED]$3")
    .replace(new RegExp(`('${SENSITIVE_HTTP_HEADER}'\\s*:\\s*')([^']*)(')`, "gi"), "$1[REDACTED]$3")
    .replace(
      new RegExp(`(\\b${SENSITIVE_HTTP_HEADER}\\s*[:=]\\s*\\\\?")((?:\\\\.|[^"\\\\])*)(\\\\?")`, "gi"),
      "$1[REDACTED]$3",
    )
    .replace(new RegExp(`(\\b${SENSITIVE_HTTP_HEADER}\\s*[:=]\\s*')([^']*)(')`, "gi"), "$1[REDACTED]$3")
    .replace(new RegExp(`(\\b${SENSITIVE_HTTP_HEADER}\\s*:\\s*)([^\\s'"\\n,;}][^\\n,;}'"]*)`, "gi"), "$1[REDACTED]")
    // Match a standalone field, not a query parameter in a URL already handled above.
    .replace(
      new RegExp(`((?:^|[\\s,;({\\['"])${SENSITIVE_HTTP_HEADER}\\s*=\\s*)([^\\s'"\\n,;}][^\\n,;}'"]*)`, "gi"),
      "$1[REDACTED]",
    )
  return redactSensitiveData(messageWithRedactedHeaders)
}

/**
 * Redacts sensitive data from an Error object, returning a new Error.
 * Preserves the stack trace but redacts the message.
 */
export function redactErrorSensitiveData(error: Error): Error {
  const redactedMessage = redactSensitiveData(error.message)
  const redactedError = new Error(redactedMessage)
  redactedError.stack = error.stack ? redactSensitiveData(error.stack) : undefined
  return redactedError
}
