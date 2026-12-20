import { userInfo } from "node:os"
import { dirname, join, posix, resolve } from "node:path"
import { toPosixPath } from "../internal/posix-path"
import {
  DEFAULT_READ_FILE_SYSTEM,
  type OmoConfigDiagnostic,
  type OmoConfigEnv,
  type OmoConfigReadFileSystem,
} from "./types"

export type OmoConfigPathCandidate = {
  readonly path: string
  readonly scope: "project" | "user"
}

export type ResolveOmoConfigPathsOptions = {
  readonly cwd: string
  readonly env?: OmoConfigEnv
  readonly fileSystem?: OmoConfigReadFileSystem
  readonly platform?: NodeJS.Platform
}

export const MAX_PROJECT_CONFIG_DIRECTORY_DEPTH = 256

const ACCOUNT_HOME_DIR = userInfo().homedir

export function resolveHomeDir(env: OmoConfigEnv = process.env): string {
  const homeDir = env.HOME ?? env.USERPROFILE ?? process.cwd()
  return homeDir.startsWith("/") ? posix.resolve(homeDir) : toPosixPath(resolve(homeDir))
}

export function resolveUserOmoConfigPath(env: OmoConfigEnv = process.env): string {
  return join(resolveUserOmoConfigDirectory(env), "omo.jsonc")
}

export function resolveUserOmoConfigDirectory(env: OmoConfigEnv = process.env): string {
  return join(resolveHomeDir(env), ".omo")
}

function detectUserOmoJsonPath(
  env: OmoConfigEnv,
  fileSystem: OmoConfigReadFileSystem,
  diagnostics?: OmoConfigDiagnostic[],
): string {
  const configDir = resolveUserOmoConfigDirectory(env)
  const jsoncPath = join(configDir, "omo.jsonc")
  if (configPathExists(jsoncPath, fileSystem, diagnostics)) return jsoncPath
  const jsonPath = join(configDir, "omo.json")
  return configPathExists(jsonPath, fileSystem, diagnostics) ? jsonPath : jsoncPath
}

export function configPathExists(
  path: string,
  fileSystem: OmoConfigReadFileSystem,
  diagnostics?: OmoConfigDiagnostic[],
  rejectSymlink = false,
): boolean {
  if (!fileSystem.lstatSync) return fileSystem.existsSync(path)
  try {
    const info = fileSystem.lstatSync(path)
    return !rejectSymlink || !info.isSymbolicLink()
  } catch (error) {
    if (!(error instanceof Error)) throw error
    if ("code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false
    diagnostics?.push({ kind: "read", path, message: `Failed to inspect ${path}: ${error.message}` })
    return false
  }
}

function detectOmoJsonPath(
  dir: string,
  fileSystem: OmoConfigReadFileSystem,
  diagnostics?: OmoConfigDiagnostic[],
): string | null {
  const omoDir = join(dir, ".omo")
  if (fileSystem.lstatSync && !configPathExists(omoDir, fileSystem, diagnostics, true)) return null
  for (const name of ["omo.jsonc", "omo.json"]) {
    const path = join(omoDir, name)
    if (configPathExists(path, fileSystem, diagnostics, true)) return path
  }
  return null
}

function realpathOrSelf(path: string, fileSystem: OmoConfigReadFileSystem): string {
  if (fileSystem.realpathSync === undefined) return path
  try {
    return fileSystem.realpathSync(path)
  } catch {
    return path
  }
}

export function findProjectConfigPathsFarthestFirst(
  cwd: string,
  homeDir: string,
  fileSystem: OmoConfigReadFileSystem,
  accountHomeDir: string = homeDir,
  diagnostics?: OmoConfigDiagnostic[],
): readonly string[] {
  // process.cwd(), HOME, and the account home can disagree in symlink form
  // (/var vs /private/var), so compare real paths while returned candidates
  // keep the caller's path form.
  const startDir = resolve(cwd)
  const boundaryDirs = [...new Set([resolve(homeDir), resolve(accountHomeDir)])]
  const realBoundaryDirs = new Set(boundaryDirs.map((path) => realpathOrSelf(path, fileSystem)))
  const nearestFirst: string[] = []
  let currentDir = startDir

  for (let depth = 0; depth < MAX_PROJECT_CONFIG_DIRECTORY_DEPTH; depth += 1) {
    const isHomeDir = boundaryDirs.includes(currentDir) || realBoundaryDirs.has(realpathOrSelf(currentDir, fileSystem))
    // A home `.omo` is a user layer, so the walk must not also claim it as a project layer.
    const configPath = isHomeDir ? null : detectOmoJsonPath(currentDir, fileSystem, diagnostics)
    if (configPath !== null) nearestFirst.push(configPath)
    if (isHomeDir) break
    const parentDir = dirname(currentDir)
    if (parentDir === currentDir) break
    currentDir = parentDir
  }

  return nearestFirst.reverse()
}

export function resolveOmoConfigPaths(
  options: ResolveOmoConfigPathsOptions,
  diagnostics?: OmoConfigDiagnostic[],
): readonly OmoConfigPathCandidate[] {
  const fileSystem = options.fileSystem ?? DEFAULT_READ_FILE_SYSTEM
  const env = options.env ?? process.env
  const userPath = detectUserOmoJsonPath(env, fileSystem, diagnostics)
  const projectPaths = findProjectConfigPathsFarthestFirst(
    options.cwd,
    resolveHomeDir(env),
    fileSystem,
    ACCOUNT_HOME_DIR,
    diagnostics,
  )
  return [
    { path: userPath, scope: "user" },
    ...projectPaths.map((path): OmoConfigPathCandidate => ({ path, scope: "project" })),
  ]
}
