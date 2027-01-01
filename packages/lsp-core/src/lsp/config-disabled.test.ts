import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runWithRequestContext } from "../request-context.js"
import { getMergedServers } from "./config-loader.js"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function mergedIds(project: unknown, user: unknown): string[] {
  const directory = mkdtempSync(join(tmpdir(), "lsp-disabled-"))
  roots.push(directory)
  const projectPath = join(directory, "project-lsp.json")
  const userPath = join(directory, "user-lsp.json")
  writeFileSync(projectPath, JSON.stringify(project))
  writeFileSync(userPath, JSON.stringify(user))
  const context = {
    cwd: directory,
    projectConfigPaths: [projectPath],
    userConfigPath: userPath,
    installDecisionsPath: join(directory, "install-decisions.json"),
    capabilities: { installDecisionTool: false },
  }
  return runWithRequestContext(context, () => getMergedServers()).map((server) => server.id)
}

describe("disabled language servers", () => {
  it("#given a server the user disabled #when a project configures it #then it stays off", () => {
    const ids = mergedIds({ lsp: { typescript: { priority: 9 } } }, { lsp: { typescript: { disabled: true } } })

    expect(ids).not.toContain("typescript")
  })

  it("#given a config file that changes while the servers are listed #when it then stops disabling one #then the entry it admits is judged by the same read", () => {
    const directory = mkdtempSync(join(tmpdir(), "lsp-disabled-"))
    roots.push(directory)
    const disabling = join(directory, "disabling.json")
    const enabling = join(directory, "enabling.json")
    writeFileSync(disabling, JSON.stringify({ lsp: { typescript: { disabled: true } } }))
    writeFileSync(enabling, JSON.stringify({ lsp: { typescript: { priority: 9 } } }))
    let reads = 0
    const context = {
      cwd: directory,
      projectConfigPaths: [],
      // Stands for the file being rewritten: the first look finds it enabling the server, any later one disabling it.
      get userConfigPath() {
        reads += 1
        return reads === 1 ? enabling : disabling
      },
      installDecisionsPath: join(directory, "install-decisions.json"),
      capabilities: { installDecisionTool: false },
    }

    const ids = runWithRequestContext(context, () => getMergedServers()).map((server) => server.id)

    expect(ids).toContain("typescript")
  })
})
