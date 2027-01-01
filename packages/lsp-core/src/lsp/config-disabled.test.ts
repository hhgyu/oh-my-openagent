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
})
