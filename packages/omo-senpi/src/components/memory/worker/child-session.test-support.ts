import { promises } from "node:fs"
import type { ExtensionFactory } from "@code-yeongyu/senpi"

/** A real senpi session with the child's guard file loaded, the way the reflection child gets it. */
export async function openChildSession(options: {
  readonly cwd: string
  readonly agentDir: string
  readonly guard: string
  readonly tools: readonly string[]
  readonly extensionFactories?: ExtensionFactory[]
}) {
  const senpi = await import("@code-yeongyu/senpi")
  // The guard refuses remote lookups for its whole process; a test process gets its own calls back.
  const lookups = { ...promises }
  const { cwd, agentDir } = options
  const settingsManager = senpi.SettingsManager.inMemory({})
  const resourceLoader = new senpi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    additionalExtensionPaths: [options.guard],
    extensionFactories: options.extensionFactories ?? [],
  })
  await resourceLoader.reload()
  const { session } = await senpi.createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    sessionManager: senpi.SessionManager.inMemory(cwd),
  })
  await session.bindExtensions({ mode: "print" })
  session.setActiveToolsByName([...options.tools])
  const answer = (tool: string, params: Record<string, unknown>) =>
    session.executeTool(tool, params, { signal: AbortSignal.timeout(15_000) }).then(
      (result) => JSON.stringify(result.content),
      (error: unknown) => `refused: ${String(error)}`,
    )
  const close = async () => {
    session.dispose()
    await session.whenToolChildClosed()
    Object.assign(promises, lookups)
  }
  return { answer, close }
}
