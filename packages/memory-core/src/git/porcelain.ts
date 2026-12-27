import { existsSync, readFileSync } from "../fs/resilient"
import { join } from "node:path"

export function describeDirtyMarkdownEncodingIssues(root: string, porcelain: string): string[] {
  return porcelain
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map(parsePorcelainPath)
    .filter((path): path is string => path?.endsWith(".md") ?? false)
    .map((path) => describeMarkdownEncodingIssue(root, path))
    .filter((issue): issue is string => issue !== null)
}

export function parsePorcelainPath(line: string): string | null {
  if (line.length < 4) return null
  const status = line.slice(0, 2)
  if (status === " D" || status === "D " || status === "DD") return null

  const rawPath = line.slice(3)
  // An untracked line names one path, so ` -> ` in it is part of the name.
  if (status === "??") return unquotePath(rawPath)
  const path = rawPath.includes(" -> ") ? (rawPath.split(" -> ").pop() ?? rawPath) : rawPath
  return path.replace(/^"|"$/g, "")
}

const ESCAPES: Readonly<Record<string, string>> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" }

// git quotes a name C-style. Under core.quotePath=false its octal escapes cover control characters only.
function unquotePath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path
  return path
    .slice(1, -1)
    .replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
      code.length === 3 ? String.fromCharCode(Number.parseInt(code, 8)) : (ESCAPES[code] ?? code),
    )
}

function describeMarkdownEncodingIssue(root: string, relativePath: string): string | null {
  const path = join(root, relativePath)
  if (!existsSync(path)) return null

  const bytes = readFileSync(path)
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return `${relativePath} has UTF-16 LE BOM`
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return `${relativePath} has UTF-16 BE BOM`
  }
  if (bytes.includes(0)) return `${relativePath} contains NUL bytes, possibly UTF-16`
  return null
}
