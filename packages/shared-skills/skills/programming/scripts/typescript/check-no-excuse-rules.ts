#!/usr/bin/env bun
// allow: SIZE_OK single AST traversal owns all no-excuse rules.
/**
 * Check TypeScript files for no-excuse violations.
 *
 * Rules:
 *   no-any-assertion       - `as any`
 *   no-unknown-assertion    - `as unknown`
 *   no-ts-ignore            - `@ts-ignore` comments
 *   no-ts-expect-error      - `@ts-expect-error` comments
 *   no-enum                 - `enum` declarations
 *   no-non-null-assertion   - `x!` postfix operator
 *   no-throw-literal        - `throw "string"` / `throw 123`
 *   no-mutable-export       - `export let` / `export var`
 *   no-any-annotation       - `: any` in annotations (opt out: `// no-excuse-ok: any`)
 *   no-explicit-any-return  - `(): any` return types (opt out: `// no-excuse-ok: any`)
 *   empty-catch             - `catch { }` or `catch (e) { }` with empty body
 *   catch-without-narrowing - catch block that uses error without instanceof narrowing
 *   oversized-file          - more than 250 pure LOC without a `// allow: SIZE_OK` comment
 *                             naming a reason in the first 10 lines
 *
 * Usage:
 *   bun run scripts/typescript/check-no-excuse-rules.ts <file-or-dir>...
 *
 * The `typescript` package is resolved from the caller project (process.cwd()),
 * not from this script's location, so the script works when executed from an
 * installed skill-cache path (e.g. ~/.codex/...) against a project checkout.
 *
 * Exit codes:
 *   0 - no violations
 *   1 - violations found
 *   2 - input error
 */

import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import process from "node:process"
import type * as tsTypes from "typescript/unstable/ast"

type TsApiModule = typeof import("typescript/unstable/async")
type TsAstModule = typeof import("typescript/unstable/ast")
type TsModule = {
  readonly api: TsApiModule
  readonly ast: TsAstModule
}

// TypeScript 7.1 exports the API at `./async` and `./ast`; 7.0 has them under `./unstable/`.
const API_LAYOUTS = [
  ["typescript/async", "typescript/ast"],
  ["typescript/unstable/async", "typescript/unstable/ast"],
] as const

// Without a node_modules folder Bun installs a required package from the registry, and that copy
// cannot find the TypeScript 7 platform binary. So only require a typescript that is installed.
function hasInstalledTypescript(directory: string): boolean {
  if (fs.existsSync(path.join(directory, "node_modules", "typescript", "package.json"))) return true
  const parent = path.dirname(directory)
  return parent !== directory && hasInstalledTypescript(parent)
}

function loadTypescriptFromCaller(): TsModule {
  // A static import resolves from this script's installed skill-cache path
  // instead of the caller project. Resolve each TypeScript 7 API subpath from
  // the caller so the script uses the project it audits.
  const callerRequire = createRequire(path.join(process.cwd(), "no-excuse-anchor.cjs"))
  for (const [apiPath, astPath] of hasInstalledTypescript(process.cwd()) ? API_LAYOUTS : []) {
    try {
      const api: Partial<TsApiModule> = callerRequire(apiPath)
      const ast: Partial<TsAstModule> = callerRequire(astPath)
      if (typeof api.API === "function" && typeof ast.isAsExpression === "function") {
        return { api: api as TsApiModule, ast: ast as TsAstModule }
      }
    } catch {
      // no-excuse-ok: catch
      // try the next layout; the error below covers a caller with neither
    }
  }
  console.error(
    `error: cannot resolve "typescript" from the caller project (${process.cwd()}). ` +
      "Install it in the project being checked (e.g. `bun add -d typescript`) and re-run.",
  )
  process.exit(2)
}

const typescript = loadTypescriptFromCaller()
const ts = typescript.ast

type RuleId =
  | "no-any-assertion"
  | "no-unknown-assertion"
  | "no-ts-ignore"
  | "no-ts-expect-error"
  | "no-enum"
  | "no-non-null-assertion"
  | "no-throw-literal"
  | "no-mutable-export"
  | "no-any-annotation"
  | "no-explicit-any-return"
  | "empty-catch"
  | "catch-without-narrowing"
  | "oversized-file"

type Violation = {
  readonly ruleId: RuleId
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly message: string
}

const INCLUDED_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"])
const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".next",
  ".nuxt",
  ".turbo",
  ".yarn",
  "coverage",
  "dist",
  "build",
  "node_modules",
])

const OPT_OUT_RE = /\/\/\s*no-excuse-ok:\s*any/
const CATCH_OK_RE = /\/\/\s*no-excuse-ok:\s*catch/
const SIZE_OK_RE = /\/\/\s*allow:\s*SIZE_OK\b\s*[-:\u2014]?\s*[^\s\-:\u2014]/
const PURE_LOC_LIMIT = 250
const LINE_TERMINATOR_RE = /\r\n|[\n\r\u2028\u2029]/

// Start and end offsets of literals, where `//` and `/*` are text rather than comments.
function literalRanges(sourceFile: tsTypes.SourceFile): ReadonlyMap<number, number> {
  const ranges = new Map<number, number>()
  const collect = (node: tsTypes.Node): void => {
    if (ts.isJsxText(node)) {
      ranges.set(node.pos, node.end)
    } else if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isRegularExpressionLiteral(node)
    ) {
      ranges.set(node.getStart(sourceFile), node.end)
    }
    node.forEachChild(collect)
  }
  collect(sourceFile)
  return ranges
}

function measureSize(sourceFile: tsTypes.SourceFile): { pureLoc: number; hasSizeMarker: boolean } {
  const source = sourceFile.text
  const literals = literalRanges(sourceFile)
  let code = ""
  let hasSizeMarker = false
  let offset = 0
  while (offset < source.length) {
    const literalEnd = literals.get(offset)
    if (literalEnd !== undefined && literalEnd > offset) {
      code += source.slice(offset, literalEnd)
      offset = literalEnd
    } else if (source.startsWith("//", offset)) {
      const length = source.slice(offset).search(LINE_TERMINATOR_RE)
      const end = length < 0 ? source.length : offset + length
      if (sourceFile.getLineAndCharacterOfPosition(offset).line < 10) {
        hasSizeMarker ||= SIZE_OK_RE.test(source.slice(offset, end))
      }
      offset = end
    } else if (source.startsWith("/*", offset)) {
      const close = source.indexOf("*/", offset + 2)
      const end = close < 0 ? source.length : close + 2
      code += source.slice(offset, end).replace(/[^\n\r\u2028\u2029]/g, "")
      offset = end
    } else {
      code += source[offset]
      offset++
    }
  }
  return { pureLoc: code.split(LINE_TERMINATOR_RE).filter((line) => line.trim()).length, hasSizeMarker }
}

function isIncludedFile(filePath: string): boolean {
  return INCLUDED_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

function isDeclarationFile(filePath: string): boolean {
  return filePath.endsWith(".d.ts") || filePath.endsWith(".d.mts") || filePath.endsWith(".d.cts")
}

function discoverFiles(inputs: string[]): string[] {
  const files: string[] = []
  for (const input of inputs) {
    const resolved = path.resolve(input)
    if (!fs.existsSync(resolved)) {
      console.error(`Path does not exist: ${resolved}`)
      process.exit(2)
    }
    if (fs.statSync(resolved).isFile()) {
      if (isIncludedFile(resolved) && !isDeclarationFile(resolved)) files.push(resolved)
      continue
    }
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!IGNORED_DIRECTORIES.has(entry.name)) walk(path.join(dir, entry.name))
        } else if (isIncludedFile(entry.name) && !isDeclarationFile(entry.name)) {
          files.push(path.join(dir, entry.name))
        }
      }
    }
    walk(resolved)
  }
  return files
}

function getLineText(sourceFile: tsTypes.SourceFile, line: number): string {
  const lineStarts = sourceFile.getLineStarts()
  const start = lineStarts[line]
  const end = line + 1 < lineStarts.length ? lineStarts[line + 1] : sourceFile.getEnd()
  return sourceFile.text.slice(start, end)
}

async function parseSourceFiles(filePaths: readonly string[]): Promise<ReadonlyMap<string, tsTypes.SourceFile>> {
  const compiler = new typescript.api.API({ cwd: process.cwd() })
  try {
    // TypeScript 7.1 renamed the public snapshot call to createSnapshot.
    const params = { openFiles: [...filePaths] }
    const { createSnapshot } = compiler as { createSnapshot?: typeof compiler.updateSnapshot }
    const snapshot = await (createSnapshot ?? compiler.updateSnapshot).call(compiler, params)
    try {
      const sourceFiles = await Promise.all(
        filePaths.map(async (filePath) => {
          const project = await snapshot.getDefaultProjectForFile(filePath)
          const sourceFile = await project?.program.getSourceFile(filePath)
          if (!sourceFile) {
            throw new Error(`TypeScript did not parse ${filePath}`)
          }
          return [filePath, sourceFile] as const
        }),
      )
      return new Map(sourceFiles)
    } finally {
      await snapshot.dispose()
    }
  } finally {
    await compiler.close()
  }
}

function analyzeFile(filePath: string, sourceFile: tsTypes.SourceFile): Violation[] {
  const source = fs.readFileSync(filePath, "utf-8")
  const violations: Violation[] = []

  const size = measureSize(sourceFile)
  if (size.pureLoc > PURE_LOC_LIMIT && !size.hasSizeMarker) {
    violations.push({
      ruleId: "oversized-file",
      filePath,
      line: 1,
      column: 1,
      message: `file has more than ${PURE_LOC_LIMIT} pure LOC; split by responsibility or add a justified SIZE_OK marker`,
    })
  }

  function pos(node: tsTypes.Node): { line: number; column: number } {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    return { line: line + 1, column: character + 1 }
  }

  function lineHasOptOut(node: tsTypes.Node): boolean {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    return OPT_OUT_RE.test(getLineText(sourceFile, line))
  }

  function visit(node: tsTypes.Node): void {
    // ── as any / as unknown ──
    if (ts.isAsExpression(node)) {
      const typeText = node.type.getText(sourceFile)
      if (typeText === "any") {
        const p = pos(node)
        violations.push({
          ruleId: "no-any-assertion",
          filePath,
          ...p,
          message: "`as any`: narrow with type guards or redesign the types",
        })
      }
      if (typeText === "unknown") {
        const p = pos(node)
        violations.push({ ruleId: "no-unknown-assertion", filePath, ...p, message: "`as unknown`: redesign the types" })
      }
    }

    // ── enum ──
    if (ts.isEnumDeclaration(node)) {
      const p = pos(node)
      violations.push({
        ruleId: "no-enum",
        filePath,
        ...p,
        message: "`enum`: use `as const` object + literal union type",
      })
    }

    // ── x! non-null assertion ──
    if (ts.isNonNullExpression(node)) {
      const p = pos(node)
      violations.push({
        ruleId: "no-non-null-assertion",
        filePath,
        ...p,
        message: "`x!`: use narrowing or optional chaining",
      })
    }

    // ── throw "literal" ──
    if (ts.isThrowStatement(node) && node.expression) {
      const expr = node.expression
      if (ts.isStringLiteral(expr) || ts.isNumericLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        const p = pos(node)
        violations.push({
          ruleId: "no-throw-literal",
          filePath,
          ...p,
          message: "`throw literal`: throw an Error subclass",
        })
      }
      if (ts.isTemplateExpression(expr)) {
        const p = pos(node)
        violations.push({
          ruleId: "no-throw-literal",
          filePath,
          ...p,
          message: "`throw template`: throw an Error subclass",
        })
      }
    }

    // ── export let / export var ──
    if (ts.isVariableStatement(node)) {
      const hasExport = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      if (hasExport) {
        const flags = node.declarationList.flags
        if (!(flags & ts.NodeFlags.Const)) {
          const p = pos(node)
          violations.push({
            ruleId: "no-mutable-export",
            filePath,
            ...p,
            message: "`export let/var`: use `export const`",
          })
        }
      }
    }

    // ── : any in annotations ──
    if (ts.isTypeReferenceNode(node) || node.kind === ts.SyntaxKind.AnyKeyword) {
      if (node.kind === ts.SyntaxKind.AnyKeyword && !lineHasOptOut(node)) {
        const parent = node.parent
        // Skip `as any` — already caught by no-any-assertion
        if (parent && ts.isAsExpression(parent)) {
          // already handled
        } else if (
          parent &&
          (ts.isParameter(parent) ||
            ts.isVariableDeclaration(parent) ||
            ts.isPropertyDeclaration(parent) ||
            ts.isPropertySignature(parent))
        ) {
          const p = pos(node)
          violations.push({
            ruleId: "no-any-annotation",
            filePath,
            ...p,
            message: "`: any` annotation: use `unknown` and narrow",
          })
        } else if (
          parent &&
          (ts.isFunctionDeclaration(parent) ||
            ts.isMethodDeclaration(parent) ||
            ts.isArrowFunction(parent) ||
            ts.isFunctionExpression(parent))
        ) {
          const p = pos(node)
          violations.push({
            ruleId: "no-explicit-any-return",
            filePath,
            ...p,
            message: "`(): any` return: use a specific type",
          })
        }
      }
    }

    // ── empty catch / catch without narrowing ──
    if (ts.isCatchClause(node)) {
      const catchLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line
      const catchLineText = getLineText(sourceFile, catchLine)
      if (!CATCH_OK_RE.test(catchLineText)) {
        const body = node.block
        const stmts = body.statements

        if (stmts.length === 0) {
          // Empty catch — swallows everything silently
          const p = pos(node)
          violations.push({
            ruleId: "empty-catch",
            filePath,
            ...p,
            message: "empty `catch` block: handle, re-throw, or remove the try/catch",
          })
        } else if (node.variableDeclaration) {
          // Has a bound variable — check if it's narrowed with instanceof
          const varName = node.variableDeclaration.name.getText(sourceFile)
          const blockText = body.getText(sourceFile)
          const hasInstanceof = blockText.includes(`instanceof`)
          const hasRethrow = blockText.includes(`throw ${varName}`) || blockText.includes(`throw new`)
          if (!hasInstanceof && !hasRethrow) {
            const p = pos(node)
            violations.push({
              ruleId: "catch-without-narrowing",
              filePath,
              ...p,
              message: "`catch` without `instanceof` narrowing or re-throw: narrow the error type or re-throw",
            })
          }
        }
      }
    }

    node.forEachChild(visit)
  }

  visit(sourceFile)

  // ── @ts-ignore / @ts-expect-error in comments ──
  // Scan all comments via regex for reliability
  const commentRegex = /\/\/\s*@ts-(ignore|expect-error)/g
  let match: RegExpExecArray | null
  while ((match = commentRegex.exec(source)) !== null) {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(match.index)
    const kind = match[1]
    violations.push({
      ruleId: kind === "ignore" ? "no-ts-ignore" : "no-ts-expect-error",
      filePath,
      line: line + 1,
      column: character + 1,
      message: `\`@ts-${kind}\`: fix the underlying type`,
    })
  }

  return violations
}

function formatViolation(v: Violation): string {
  return `${v.filePath}:${v.line}:${v.column}: [${v.ruleId}] ${v.message}`
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    console.error("usage: check-no-excuse-rules.ts <file-or-dir>...")
    process.exit(2)
  }

  const files = discoverFiles(args)
  if (files.length === 0) {
    console.error("No TypeScript files found.")
    process.exit(2)
  }

  const sourceFiles = await parseSourceFiles(files)
  const violations = files.flatMap((filePath) => {
    const sourceFile = sourceFiles.get(filePath)
    if (!sourceFile) {
      throw new Error(`TypeScript did not parse ${filePath}`)
    }
    return analyzeFile(filePath, sourceFile)
  })

  if (violations.length === 0) {
    console.log(`No violations in ${files.length} file(s).`)
    return
  }

  for (const v of violations) {
    console.error(formatViolation(v))
  }
  console.error(`\n${violations.length} violation(s) in ${files.length} file(s).`)
  process.exit(1)
}

await main()
