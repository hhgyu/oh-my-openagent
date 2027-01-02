import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, realpathSync, statSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildIdentityPaths } from "@oh-my-opencode/memory-core"

import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { createMemoryIdentityContext } from "./context"
import { createIdentityRuntime } from "./identity-runtime"
import { currentLaunchScope, withLaunchScope, type LaunchScope } from "./launch-facts"
import { componentContext, loadedMemoryConfig, memorySettings } from "./memory.test-support"
import { probeBwrapUsability } from "./sandbox-bwrap-probe"
import type { ReflectionSandbox, ReflectionSpawnArgs } from "./worker"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))
const realBwrap = process.platform === "linux" ? Bun.which("bwrap") : null
const realBwrapUsable = realBwrap !== null && (await probeBwrapUsability(realBwrap)).usable

describe("memory identity runtime", () => {
  test.each(["manual", "different", "aborted", "shared", "success", "failure"] as const)(
    "#given overlapping identity observers (%s) #when the owner settles #then cancellation belongs to each caller",
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), "omo-reconcile-flight-"))
      roots.push(root)
      const identity = createMemoryIdentityContext({
        identity: "agent-test",
        identityPaths: buildIdentityPaths(root, "agent-test"),
        binding: { identity: "agent-test", repoPathHash: "hash", boundAt: 1 },
      })
      const runtime = createIdentityRuntime(identity, {
        loadConfig: () => loadedMemoryConfig(memorySettings()),
        cwd: () => root,
        resolveModelRegistry: () => undefined,
      })
      const state = await runtime.store.readState()
      const readState = runtime.store.readState.bind(runtime.store)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<typeof state>()
      const probe = spyOn(runtime.store, "readState")
        .mockImplementationOnce(() => {
          entered.resolve()
          return release.promise
        })
        .mockImplementation(readState)
      const controller = new AbortController()
      const joiner = new AbortController()
      const reason = new DOMException("Settle observer budget exhausted", "TimeoutError")
      const ownReason = new Error("joining observer retired")
      const failure = new Error("reservation read failed")
      const first = runtime.reconcile(controller.signal).catch((error: unknown) => error)
      const second = runtime
        .reconcile(kind === "manual" ? undefined : kind === "shared" ? controller.signal : joiner.signal)
        .catch((error: unknown) => error)
      try {
        await entered.promise
        expect(probe).toHaveBeenCalledTimes(1)
        if (kind === "aborted") joiner.abort(ownReason)
        if (kind !== "success") controller.abort(reason)
        if (kind === "failure") release.reject(failure)
        else release.resolve(state)
        expect(await first).toBe(kind === "success" ? undefined : kind === "failure" ? failure : reason)
        expect(await second).toBe(
          kind === "shared" ? reason : kind === "aborted" ? ownReason : kind === "failure" ? failure : undefined,
        )
        expect(probe).toHaveBeenCalledTimes(kind === "manual" || kind === "different" ? 3 : kind === "success" ? 2 : 1)
        probe.mockRestore()
        await runtime.reconcile()
      } finally {
        release.resolve(state)
        await Promise.all([first, second])
        probe.mockRestore()
      }
    },
  )

  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "#given an unresolved reflection child command #when the real lazy sandbox is constructed #then the unsandboxed escape reaches the injected logger",
    async () => {
      // given
      const root = await mkdtemp(join(tmpdir(), "omo-memory-identity-runtime-"))
      roots.push(root)
      const paths = buildIdentityPaths(root, "agent-test")
      await Promise.all(
        [paths.repo, paths.transcripts, paths.reflection, paths.reflectionSessions, paths.worktrees].map((path) =>
          mkdir(path, { recursive: true }),
        ),
      )
      const binDir = join(root, "bin")
      await mkdir(binDir)
      const sandboxExecutable = join(binDir, process.platform === "darwin" ? "sandbox-exec" : "bwrap")
      await writeFile(sandboxExecutable, "#!/bin/sh\nexit 0\n")
      await chmod(sandboxExecutable, 0o755)
      const identity = createMemoryIdentityContext({
        identity: "agent-test",
        identityPaths: paths,
        binding: { identity: "agent-test", repoPathHash: "hash", boundAt: 1 },
      })
      const ctx = componentContext()
      const previousPath = process.env.PATH
      const previousAgentDir = process.env.SENPI_CODING_AGENT_DIR
      process.env.PATH = `${binDir}${process.platform === "win32" ? ";" : ":"}${previousPath ?? ""}`
      process.env.SENPI_CODING_AGENT_DIR = paths.runtime

      try {
        const runtime = createIdentityRuntime(identity, {
          loadConfig: () => loadedMemoryConfig(memorySettings()),
          cwd: () => root,
          resolveModelRegistry: () => undefined,
          logger: ctx.logger,
        })
        const sandbox = (runtime.runner as unknown as { options: { sandbox: ReflectionSandbox } }).options.sandbox
        const spawnArgs: ReflectionSpawnArgs = {
          runId: "reflection-run-visible",
          attempt: 1,
          hardDeadlineAt: Date.now() + 10_000,
          category: "quick",
          conversationIds: ["conversation-a"],
          model: "fixture/model",
          command: "missing-senpi",
          args: [],
          cwd: paths.worktrees,
          env: { PATH: "" },
          detached: true,
          paths: {
            sessionDir: paths.reflectionSessions,
            worktree: paths.worktrees,
            gitCommonDir: paths.repo,
            transcript: join(paths.transcripts, "transcript.json"),
            persona: join(paths.reflectionSessions, "persona.md"),
            prompt: join(paths.reflectionSessions, "prompt.md"),
            commitMessage: join(paths.reflectionSessions, "commit-message.txt"),
          },
        }

        // when
        await sandbox(spawnArgs)

        // then
        expect(ctx.logs).toContainEqual({
          level: "warn",
          message: "memory reflection sandbox degraded",
          details: {
            identity: "agent-test",
            runId: "reflection-run-visible",
            warning:
              'reflection sandbox unavailable: inner command "missing-senpi" is not absolute and could not be resolved; running unsandboxed',
          },
        })
      } finally {
        if (previousPath === undefined) delete process.env.PATH
        else process.env.PATH = previousPath
        if (previousAgentDir === undefined) delete process.env.SENPI_CODING_AGENT_DIR
        else process.env.SENPI_CODING_AGENT_DIR = previousAgentDir
      }
    },
    30_000,
  )

  test.skipIf(process.platform !== "linux")(
    "#given auto policy and a bwrap whose smoke is denied at spawn time #when three reflection spawns run #then each runs unsandboxed and the degradation is logged once",
    async () => {
      // given
      const root = await mkdtemp(join(tmpdir(), "omo-memory-identity-runtime-deferred-"))
      roots.push(root)
      const paths = buildIdentityPaths(root, "agent-test")
      await Promise.all(
        [paths.repo, paths.transcripts, paths.reflection, paths.reflectionSessions, paths.worktrees].map((path) =>
          mkdir(path, { recursive: true }),
        ),
      )
      const binDir = join(root, "bin")
      await mkdir(binDir)
      const bwrap = join(binDir, "bwrap")
      await writeFile(bwrap, "#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n")
      await chmod(bwrap, 0o755)
      const innerCommand = join(binDir, "senpi-fake")
      await writeFile(innerCommand, "#!/bin/sh\nexit 0\n")
      await chmod(innerCommand, 0o755)
      const identity = createMemoryIdentityContext({
        identity: "agent-test",
        identityPaths: paths,
        binding: { identity: "agent-test", repoPathHash: "hash", boundAt: 1 },
      })
      const ctx = componentContext()
      const previousPath = process.env.PATH
      const previousAgentDir = process.env.SENPI_CODING_AGENT_DIR
      process.env.PATH = `${binDir}:${previousPath ?? ""}`
      process.env.SENPI_CODING_AGENT_DIR = paths.runtime

      try {
        const runtime = createIdentityRuntime(identity, {
          loadConfig: () => loadedMemoryConfig(memorySettings()),
          cwd: () => root,
          resolveModelRegistry: () => undefined,
          logger: ctx.logger,
        })
        const sandbox = (runtime.runner as unknown as { options: { sandbox: ReflectionSandbox } }).options.sandbox
        const spawnArgs = (runId: string): ReflectionSpawnArgs => ({
          runId,
          attempt: 1,
          hardDeadlineAt: Date.now() + 10_000,
          category: "quick",
          conversationIds: ["conversation-a"],
          model: "fixture/model",
          command: innerCommand,
          args: [],
          cwd: paths.worktrees,
          env: { PATH: binDir },
          detached: true,
          paths: {
            sessionDir: paths.reflectionSessions,
            worktree: paths.worktrees,
            gitCommonDir: paths.repo,
            transcript: join(paths.transcripts, "transcript.json"),
            persona: join(paths.reflectionSessions, "persona.md"),
            prompt: join(paths.reflectionSessions, "prompt.md"),
            commitMessage: join(paths.reflectionSessions, "commit-message.txt"),
          },
        })

        // when
        const transformed = [
          await sandbox(spawnArgs("reflection-run-1")),
          await sandbox(spawnArgs("reflection-run-2")),
          await sandbox(spawnArgs("reflection-run-3")),
        ]

        // then
        expect(transformed.map((args) => args.command)).toEqual([innerCommand, innerCommand, innerCommand])
        const degraded = ctx.logs.filter((entry) => entry.message === "memory reflection sandbox degraded")
        expect(degraded).toHaveLength(1)
        expect(degraded[0]).toMatchObject({
          level: "warn",
          details: { identity: "agent-test", runId: "reflection-run-1" },
        })
        expect(JSON.stringify(degraded[0]?.details)).toContain("setting up uid map: Permission denied")
      } finally {
        if (previousPath === undefined) delete process.env.PATH
        else process.env.PATH = previousPath
        if (previousAgentDir === undefined) delete process.env.SENPI_CODING_AGENT_DIR
        else process.env.SENPI_CODING_AGENT_DIR = previousAgentDir
      }
    },
    30_000,
  )
})

async function renderReflectionSandboxAgentDir(envShape: {
  readonly omo?: string
  readonly senpi?: string
  /** Environment the reflection child would inherit before the runtime transforms it. */
  readonly inheritedChildEnv?: NodeJS.ProcessEnv
}): Promise<{
  readonly fakeHome: string
  readonly paths: ReturnType<typeof buildIdentityPaths>
  readonly renderedArgs: readonly string[]
  readonly childEnv: NodeJS.ProcessEnv
}> {
  // given: an isolated identity root, a fake sandbox-exec/bwrap on PATH so the seatbelt profile or
  // bwrap args render, and a fake absolute inner command so the sandbox does not degrade.
  const root = await mkdtemp(join(tmpdir(), "omo-memory-agent-dir-"))
  roots.push(root)
  const paths = buildIdentityPaths(root, "agent-dir-test")
  await Promise.all(
    [paths.repo, paths.transcripts, paths.reflection, paths.reflectionSessions, paths.worktrees].map((path) =>
      mkdir(path, { recursive: true }),
    ),
  )
  const binDir = join(root, "bin")
  await mkdir(binDir)
  for (const name of [process.platform === "darwin" ? "sandbox-exec" : "bwrap", "senpi-fake"]) {
    const exe = join(binDir, name)
    await writeFile(exe, "#!/bin/sh\nexit 0\n")
    await chmod(exe, 0o755)
  }
  // Seeded fake home: agent-dir resolution stays HOST-INDEPENDENT (never reads the real $HOME or
  // its ambient ~/.omo/settings.json sentinel) and the seeded sentinel forces the flat `~/.omo`
  // branch for the no-env case. Only this temp tree is mkdir'd, so the suite never writes into a
  // contributor's or runner's real home.
  const fakeHome = join(root, "fake-home")
  await mkdir(join(fakeHome, ".omo"), { recursive: true })
  const sentinelPath = join(fakeHome, ".omo", "settings.json")
  const injectedEnv: Record<string, string | undefined> = {}
  if (envShape.omo !== undefined) injectedEnv.OMO_CODING_AGENT_DIR = envShape.omo
  if (envShape.senpi !== undefined) injectedEnv.SENPI_CODING_AGENT_DIR = envShape.senpi
  const snapshot = {
    PATH: process.env.PATH,
    OMO_CODING_AGENT_DIR: process.env.OMO_CODING_AGENT_DIR,
    SENPI_CODING_AGENT_DIR: process.env.SENPI_CODING_AGENT_DIR,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  }
  process.env.PATH = `${binDir}${process.platform === "win32" ? ";" : ":"}${snapshot.PATH ?? ""}`
  delete process.env.OMO_CODING_AGENT_DIR
  delete process.env.SENPI_CODING_AGENT_DIR
  delete process.env.PI_CODING_AGENT_DIR
  delete process.env.XDG_CONFIG_HOME
  try {
    const identity = createMemoryIdentityContext({
      identity: "agent-dir-test",
      identityPaths: paths,
      binding: { identity: "agent-dir-test", repoPathHash: "hash", boundAt: 1 },
    })
    const runtime = createIdentityRuntime(identity, {
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      cwd: () => root,
      resolveModelRegistry: () => undefined,
      resolveAgentDir: () =>
        resolveAgentHome({ env: injectedEnv, homeDir: fakeHome, exists: (p) => p === sentinelPath }),
    })
    const sandbox = (runtime.runner as unknown as { options: { sandbox: ReflectionSandbox } }).options.sandbox
    const transformed = await sandbox({
      runId: "reflection-run-agent-dir",
      attempt: 1,
      hardDeadlineAt: Date.now() + 10_000,
      category: "quick",
      conversationIds: ["conversation-a"],
      model: "fixture/model",
      command: join(binDir, "senpi-fake"),
      args: [],
      cwd: paths.worktrees,
      env: { PATH: "", ...(envShape.inheritedChildEnv ?? {}) },
      detached: true,
      paths: {
        sessionDir: paths.reflectionSessions,
        worktree: paths.worktrees,
        gitCommonDir: paths.repo,
        transcript: join(paths.transcripts, "transcript.json"),
        persona: join(paths.reflectionSessions, "persona.md"),
        prompt: join(paths.reflectionSessions, "prompt.md"),
        commitMessage: join(paths.reflectionSessions, "commit-message.txt"),
      },
    })
    return { fakeHome, paths, renderedArgs: transformed.args, childEnv: transformed.env }
  } finally {
    for (const [key, value] of Object.entries(snapshot)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function sandboxGrantsWrite(renderedArgs: readonly string[], agentDirReal: string): boolean {
  if (process.platform === "darwin") {
    const profile = renderedArgs[1]
    return (
      typeof profile === "string" && profile.includes(`(allow file-write* (subpath ${JSON.stringify(agentDirReal)}))`)
    )
  }
  for (let i = 0; i + 2 < renderedArgs.length; i++) {
    if (renderedArgs[i] === "--bind" && renderedArgs[i + 1] === agentDirReal && renderedArgs[i + 2] === agentDirReal) {
      return true
    }
  }
  return false
}

describe("memory identity runtime backfills runtime dirs of existing identities (#7012)", () => {
  // From the WSL2 report on #7012: identities created before newer layout entries existed have
  // some runtime dirs but not reflection-sessions/viewers/push-queue, and nothing backfilled them,
  // so bwrap's writable bind of runtime/reflection-sessions died with "Can't find source path".
  // Approach ported from #7236 by @AceRothstein71: ensure every runtime dir before each launch.
  test("#given an identity that predates the layout #when a reserved reflection run launches #then every missing runtime dir exists before the runner builds the sandbox", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-memory-identity-runtime-predates-layout-"))
    roots.push(root)
    const paths = buildIdentityPaths(root, "agent-old")
    await mkdir(paths.transcripts, { recursive: true })
    await mkdir(paths.locks, { recursive: true })
    await mkdir(paths.reflection, { recursive: true })
    expect(existsSync(paths.reflectionSessions)).toBe(false)
    expect(existsSync(paths.viewers)).toBe(false)
    expect(existsSync(paths.pushQueue)).toBe(false)
    const identity = createMemoryIdentityContext({
      identity: "agent-old",
      identityPaths: paths,
      binding: { identity: "agent-old", repoPathHash: "hash", boundAt: 1 },
    })
    const ctx = componentContext()
    const runtime = createIdentityRuntime(identity, {
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      cwd: () => root,
      resolveModelRegistry: () => undefined,
      logger: ctx.logger,
    })
    const reserved = await runtime.store.tryReserve({
      trigger: "manual",
      conversationIds: ["conversation-a"],
      snapshots: [],
    })
    if (reserved.status !== "active") throw new Error("expected an active manual reservation")

    // when
    await runtime.launch(reserved.run)

    // then
    expect(existsSync(paths.reflectionSessions)).toBe(true)
    expect(existsSync(paths.viewers)).toBe(true)
    expect(existsSync(paths.pushQueue)).toBe(true)
  }, 30_000)

  test("#given the backfill failed once #when the blocker is gone and a later run launches #then the backfill is retried instead of the failure being cached", async () => {
    // given: a plain file where runtime/reflection-sessions belongs makes the first backfill fail
    const root = await mkdtemp(join(tmpdir(), "omo-memory-identity-runtime-backfill-retry-"))
    roots.push(root)
    const paths = buildIdentityPaths(root, "agent-retry")
    await mkdir(join(paths.reflectionSessions, ".."), { recursive: true })
    await writeFile(paths.reflectionSessions, "not a directory")
    const identity = createMemoryIdentityContext({
      identity: "agent-retry",
      identityPaths: paths,
      binding: { identity: "agent-retry", repoPathHash: "hash", boundAt: 1 },
    })
    const ctx = componentContext()
    const runtime = createIdentityRuntime(identity, {
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      cwd: () => root,
      resolveModelRegistry: () => undefined,
      logger: ctx.logger,
    })
    const first = await runtime.store.tryReserve({
      trigger: "manual",
      conversationIds: ["conversation-a"],
      snapshots: [],
    })
    if (first.status !== "active") throw new Error("expected an active manual reservation")
    await runtime.launch(first.run)
    const warning = ctx.logs.find(
      (log) => log.level === "warn" && log.message.includes("could not create its runtime directories"),
    )
    expect(warning?.message).toContain("retries on the next run")
    expect(existsSync(paths.viewers)).toBe(true)

    // when: the blocker is removed and the next launch runs in the same runtime
    await rm(paths.reflectionSessions)
    await runtime.launch(first.run)

    // then
    expect(statSync(paths.reflectionSessions).isDirectory()).toBe(true)
  }, 30_000)

  test.skipIf(process.platform === "win32")(
    "#given a fresh identity #when the backfill creates its runtime dirs #then they are owner-only (0700)",
    async () => {
      // given
      const root = await mkdtemp(join(tmpdir(), "omo-memory-identity-runtime-backfill-mode-"))
      roots.push(root)
      const paths = buildIdentityPaths(root, "agent-mode")
      const identity = createMemoryIdentityContext({
        identity: "agent-mode",
        identityPaths: paths,
        binding: { identity: "agent-mode", repoPathHash: "hash", boundAt: 1 },
      })
      const ctx = componentContext()
      const runtime = createIdentityRuntime(identity, {
        loadConfig: () => loadedMemoryConfig(memorySettings()),
        cwd: () => root,
        resolveModelRegistry: () => undefined,
        logger: ctx.logger,
      })
      const reserved = await runtime.store.tryReserve({
        trigger: "manual",
        conversationIds: ["conversation-a"],
        snapshots: [],
      })
      if (reserved.status !== "active") throw new Error("expected an active manual reservation")

      // when
      await runtime.launch(reserved.run)

      // then
      for (const dir of [paths.reflectionSessions, paths.viewers, paths.pushQueue]) {
        expect(statSync(dir).mode & 0o777).toBe(0o700)
      }
    },
    30_000,
  )
})

describe("memory identity runtime parent repository containment (#17576)", () => {
  test.skipIf(process.platform !== "darwin")(
    "#given the identity runtime's Darwin sandbox #when the Seatbelt profile is rendered #then only the active worktree and run session are writable",
    async () => {
      // given
      const root = await mkdtemp(join(tmpdir(), "omo-memory-parent-repo-sandbox-"))
      roots.push(root)
      const paths = buildIdentityPaths(root, "agent-parent-repo")
      const activeWorktree = join(paths.worktrees, "reflection-run-parent-repo")
      const sessionDir = join(paths.reflectionSessions, "reflection-run-parent-repo")
      await Promise.all(
        [
          paths.repo,
          paths.transcripts,
          paths.reflection,
          paths.reflectionSessions,
          paths.worktrees,
          activeWorktree,
          sessionDir,
        ].map((path) => mkdir(path, { recursive: true })),
      )
      const binDir = join(root, "bin")
      await mkdir(binDir)
      for (const name of ["sandbox-exec", "senpi-fake"]) {
        const exe = join(binDir, name)
        await writeFile(exe, "#!/bin/sh\nexit 0\n")
        await chmod(exe, 0o755)
      }
      const identity = createMemoryIdentityContext({
        identity: "agent-parent-repo",
        identityPaths: paths,
        binding: { identity: "agent-parent-repo", repoPathHash: "hash", boundAt: 1 },
      })
      const previousPath = process.env.PATH
      process.env.PATH = `${binDir}:${previousPath ?? ""}`

      try {
        const runtime = createIdentityRuntime(identity, {
          loadConfig: () => loadedMemoryConfig(memorySettings()),
          cwd: () => root,
          resolveModelRegistry: () => undefined,
          resolveAgentDir: () => join(root, "agent-dir"),
        })
        const sandbox = (runtime.runner as unknown as { options: { sandbox: ReflectionSandbox } }).options.sandbox

        // when
        const transformed = await sandbox({
          runId: "reflection-run-parent-repo",
          attempt: 1,
          hardDeadlineAt: Date.now() + 10_000,
          category: "quick",
          conversationIds: ["conversation-a"],
          model: "fixture/model",
          command: join(binDir, "senpi-fake"),
          args: [],
          cwd: activeWorktree,
          env: { PATH: "" },
          detached: true,
          paths: {
            sessionDir,
            worktree: activeWorktree,
            gitCommonDir: paths.repo,
            transcript: join(paths.transcripts, "transcript.json"),
            persona: join(sessionDir, "persona.md"),
            prompt: join(sessionDir, "prompt.md"),
            commitMessage: join(sessionDir, "commit-message.txt"),
          },
        })

        // then
        expect(sandboxGrantsWrite(transformed.args, realpathSync(activeWorktree))).toBe(true)
        expect(sandboxGrantsWrite(transformed.args, realpathSync(sessionDir))).toBe(true)
        for (const denied of [paths.repo, paths.worktrees, paths.reflectionSessions, paths.reflection]) {
          expect(sandboxGrantsWrite(transformed.args, realpathSync(denied))).toBe(false)
        }
      } finally {
        if (previousPath === undefined) delete process.env.PATH
        else process.env.PATH = previousPath
      }
    },
  )

  test.skipIf(process.platform !== "linux")(
    "#given the identity runtime's Linux sandbox #when bwrap arguments are rendered #then only the active worktree and run session are writable",
    async () => {
      // given
      const root = realpathSync(await mkdtemp(join(process.cwd(), ".omo-memory-identity-runtime-linux-")))
      roots.push(root)
      const paths = buildIdentityPaths(root, "agent-linux")
      const activeWorktree = join(paths.worktrees, "reflection-run-linux")
      const sessionDir = join(paths.reflectionSessions, "reflection-run-linux")
      const agentDir = join(root, "agent-dir")
      await Promise.all(
        [
          paths.repo,
          paths.transcripts,
          paths.reflection,
          paths.reflectionSessions,
          paths.worktrees,
          activeWorktree,
          sessionDir,
          agentDir,
        ].map((path) => mkdir(path, { recursive: true })),
      )
      const binDir = join(root, "bin")
      await mkdir(binDir)
      const bwrap = join(binDir, "bwrap")
      const innerCommand = join(binDir, "senpi-fake")
      await writeFile(bwrap, "#!/bin/sh\nexit 0\n")
      await writeFile(innerCommand, "#!/bin/sh\nexit 0\n")
      await Promise.all([chmod(bwrap, 0o755), chmod(innerCommand, 0o755)])
      const identity = createMemoryIdentityContext({
        identity: "agent-linux",
        identityPaths: paths,
        binding: { identity: "agent-linux", repoPathHash: "hash", boundAt: 1 },
      })
      const previousPath = process.env.PATH
      const previousXdgConfigHome = process.env.XDG_CONFIG_HOME
      process.env.PATH = `${binDir}:${previousPath ?? ""}`
      delete process.env.XDG_CONFIG_HOME

      try {
        const runtime = createIdentityRuntime(identity, {
          loadConfig: () => loadedMemoryConfig(memorySettings()),
          cwd: () => root,
          resolveModelRegistry: () => undefined,
          resolveAgentDir: () => agentDir,
        })
        const sandbox = (runtime.runner as unknown as { options: { sandbox: ReflectionSandbox } }).options.sandbox

        // when
        const transformed = await sandbox({
          runId: "reflection-run-linux",
          attempt: 1,
          hardDeadlineAt: Date.now() + 10_000,
          category: "quick",
          conversationIds: ["conversation-a"],
          model: "fixture/model",
          command: innerCommand,
          args: [],
          cwd: activeWorktree,
          env: { PATH: binDir },
          detached: true,
          paths: {
            sessionDir,
            worktree: activeWorktree,
            gitCommonDir: paths.repo,
            transcript: join(paths.transcripts, "transcript.json"),
            persona: join(sessionDir, "persona.md"),
            prompt: join(sessionDir, "prompt.md"),
            commitMessage: join(sessionDir, "commit-message.txt"),
          },
        })
        const bindTargets = new Set<string>()
        for (let index = 0; index + 2 < transformed.args.length; index += 1) {
          if (transformed.args[index] === "--bind") bindTargets.add(transformed.args[index + 2] ?? "")
        }

        // then
        expect(bindTargets).toEqual(
          new Set([realpathSync(activeWorktree), realpathSync(sessionDir), realpathSync(agentDir)]),
        )
        for (const denied of [paths.repo, paths.worktrees, paths.reflectionSessions, paths.reflection]) {
          expect(bindTargets.has(realpathSync(denied))).toBe(false)
        }
      } finally {
        if (previousPath === undefined) delete process.env.PATH
        else process.env.PATH = previousPath
        if (previousXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
        else process.env.XDG_CONFIG_HOME = previousXdgConfigHome
      }
    },
  )

  const liveSandboxAvailable =
    (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) ||
    (process.platform === "linux" && realBwrapUsable)
  test.skipIf(!liveSandboxAvailable)(
    "#given the identity runtime's live OS sandbox #when a child writes the parent repo and active worktree #then the repo write fails with EPERM/EROFS and the worktree write succeeds",
    async () => {
      // given
      const root = realpathSync(
        await mkdtemp(
          join(process.platform === "linux" ? process.cwd() : tmpdir(), "omo-memory-identity-runtime-live-"),
        ),
      )
      roots.push(root)
      const paths = buildIdentityPaths(root, "agent-live")
      const activeWorktree = join(paths.worktrees, "reflection-run-live")
      const sessionDir = join(paths.reflectionSessions, "reflection-run-live")
      const agentDir = join(root, "agent-dir")
      await Promise.all(
        [
          paths.repo,
          paths.transcripts,
          paths.reflection,
          paths.reflectionSessions,
          paths.worktrees,
          activeWorktree,
          sessionDir,
          agentDir,
        ].map((path) => mkdir(path, { recursive: true })),
      )
      const identity = createMemoryIdentityContext({
        identity: "agent-live",
        identityPaths: paths,
        binding: { identity: "agent-live", repoPathHash: "hash", boundAt: 1 },
      })
      const settings = memorySettings()
      const runtime = createIdentityRuntime(identity, {
        loadConfig: () =>
          loadedMemoryConfig(memorySettings({ reflection: { ...settings.reflection, sandbox: "required" } })),
        cwd: () => root,
        resolveModelRegistry: () => undefined,
        resolveAgentDir: () => agentDir,
      })
      const sandbox = (runtime.runner as unknown as { options: { sandbox: ReflectionSandbox } }).options.sandbox
      const baseArgs: Omit<ReflectionSpawnArgs, "args"> = {
        runId: "reflection-run-live",
        attempt: 1,
        hardDeadlineAt: Date.now() + 10_000,
        category: "quick",
        conversationIds: ["conversation-a"],
        model: "fixture/model",
        command: "/bin/sh",
        cwd: activeWorktree,
        env: { PATH: process.env.PATH ?? "" },
        detached: true,
        paths: {
          sessionDir,
          worktree: activeWorktree,
          gitCommonDir: paths.repo,
          transcript: join(paths.transcripts, "transcript.json"),
          persona: join(sessionDir, "persona.md"),
          prompt: join(sessionDir, "prompt.md"),
          commitMessage: join(sessionDir, "commit-message.txt"),
        },
      }
      const runWrite = async (target: string): Promise<{ readonly code: number; readonly stderr: string }> => {
        const transformed = await sandbox({
          ...baseArgs,
          args: ["-c", 'printf "written" > "$1"', "sh", target],
        })
        const child = Bun.spawn([transformed.command, ...transformed.args], {
          cwd: transformed.cwd,
          env: transformed.env,
          stdout: "pipe",
          stderr: "pipe",
        })
        const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
        return { code, stderr }
      }

      // when
      const deniedPath = join(paths.repo, "denied.txt")
      const allowedPath = join(activeWorktree, "allowed.txt")
      const denied = await runWrite(deniedPath)
      const allowed = await runWrite(allowedPath)

      // then
      expect(denied.code).not.toBe(0)
      expect(denied.stderr).toContain(
        process.platform === "darwin" ? "Operation not permitted" : "Read-only file system",
      )
      expect(existsSync(deniedPath)).toBe(false)
      expect(allowed.code).toBe(0)
      expect(allowed.stderr).toBe("")
      expect(existsSync(allowedPath)).toBe(true)
    },
  )
})

describe("memory identity runtime agent-dir resolution", () => {
  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "#given a rendered reflection sandbox #when OMO_CODING_AGENT_DIR is set #then the agent-dir runtimeWrites grant equals the resolved agent dir",
    async () => {
      // given
      const omoAgentDir = await mkdtemp(join(tmpdir(), "omo-omo-agent-dir-"))
      roots.push(omoAgentDir)
      // when
      const { renderedArgs } = await renderReflectionSandboxAgentDir({ omo: omoAgentDir })
      // then: assert the LITERAL injected dir. The stale expression ignores
      // OMO_CODING_AGENT_DIR, so it can never grant this dir on any host.
      expect(sandboxGrantsWrite(renderedArgs, realpathSync(omoAgentDir))).toBe(true)
    },
    30_000,
  )

  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "#given a rendered reflection sandbox #when only SENPI_CODING_AGENT_DIR is set #then the agent-dir runtimeWrites grant equals the resolved agent dir",
    async () => {
      // given
      const senpiAgentDir = await mkdtemp(join(tmpdir(), "omo-senpi-agent-dir-"))
      roots.push(senpiAgentDir)
      // when: SENPI_ is visible only to the injected resolver, not process.env, so the
      // stale expression's process.env.SENPI_CODING_AGENT_DIR read cannot mimic it.
      const { renderedArgs } = await renderReflectionSandboxAgentDir({ senpi: senpiAgentDir })
      // then
      expect(sandboxGrantsWrite(renderedArgs, realpathSync(senpiAgentDir))).toBe(true)
    },
    30_000,
  )

  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "#given a rendered reflection sandbox #when no agent-dir env is set #then the agent-dir runtimeWrites grant equals the sentinel-gated branded home",
    async () => {
      // when: OMO_, SENPI_ and PI_ unset; the seeded sentinel forces the flat `~/.omo` branch.
      const { fakeHome, renderedArgs } = await renderReflectionSandboxAgentDir({})
      // then: assert the LITERAL join(fakeHome, ".omo"). The stale expression resolves
      // join(realHome, ".senpi", "agent"), which a fresh fakeHome can never equal on any host,
      // sentinel present or absent - so this discriminates on CI runners too, not just here.
      expect(sandboxGrantsWrite(renderedArgs, realpathSync(join(fakeHome, ".omo")))).toBe(true)
    },
    30_000,
  )

  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "#given a rendered reflection sandbox #when the child environment is transformed #then every agent-dir variable pins the granted directory",
    async () => {
      // given
      const omoAgentDir = await mkdtemp(join(tmpdir(), "omo-pinned-agent-dir-"))
      roots.push(omoAgentDir)

      // when
      const { renderedArgs, childEnv } = await renderReflectionSandboxAgentDir({ omo: omoAgentDir })

      // then: the child cannot re-resolve its agent dir from the reflection worktree cwd, and the
      // pin names the SAME directory the sandbox granted - a pin outside the grant is the EPERM
      // the credential lock reported.
      expect(sandboxGrantsWrite(renderedArgs, realpathSync(omoAgentDir))).toBe(true)
      expect(childEnv.OMO_CODING_AGENT_DIR).toBe(omoAgentDir)
      expect(childEnv.SENPI_CODING_AGENT_DIR).toBe(omoAgentDir)
      expect(childEnv.PI_CODING_AGENT_DIR).toBe(omoAgentDir)
    },
    30_000,
  )

  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "#given an inherited agent-dir variable pointing elsewhere #when the reflection child environment is built #then the pin wins and no second home is granted",
    async () => {
      // given: the parent leaked an agent dir the sandbox never granted (the engine reads the first
      // DEFINED name across OMO_/SENPI_/PI_, so a stale value would otherwise beat the pin).
      const grantedAgentDir = await mkdtemp(join(tmpdir(), "omo-granted-agent-dir-"))
      const staleAgentDir = await mkdtemp(join(tmpdir(), "omo-stale-agent-dir-"))
      roots.push(grantedAgentDir, staleAgentDir)

      // when
      const { renderedArgs, childEnv } = await renderReflectionSandboxAgentDir({
        omo: grantedAgentDir,
        inheritedChildEnv: {
          OMO_CODING_AGENT_DIR: staleAgentDir,
          SENPI_CODING_AGENT_DIR: staleAgentDir,
          PI_CODING_AGENT_DIR: staleAgentDir,
        },
      })

      // then
      expect(childEnv.OMO_CODING_AGENT_DIR).toBe(grantedAgentDir)
      expect(childEnv.SENPI_CODING_AGENT_DIR).toBe(grantedAgentDir)
      expect(childEnv.PI_CODING_AGENT_DIR).toBe(grantedAgentDir)
      expect(sandboxGrantsWrite(renderedArgs, realpathSync(grantedAgentDir))).toBe(true)
      expect(sandboxGrantsWrite(renderedArgs, realpathSync(staleAgentDir))).toBe(false)
    },
    30_000,
  )
})

describe("memory identity runtime binds every launch to its own run (#10339)", () => {
  async function runtimeSeeingScopes(
    name: string,
  ): Promise<{ runtime: ReturnType<typeof createIdentityRuntime>; seen: (LaunchScope | undefined)[] }> {
    const root = await mkdtemp(join(tmpdir(), `omo-memory-identity-runtime-scope-${name}-`))
    roots.push(root)
    const identity = createMemoryIdentityContext({
      identity: name,
      identityPaths: buildIdentityPaths(root, name),
      binding: { identity: name, repoPathHash: "hash", boundAt: 1 },
    })
    const seen: (LaunchScope | undefined)[] = []
    const runtime = createIdentityRuntime(identity, {
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      cwd: () => root,
      resolveModelRegistry: () => undefined,
      // The runner resolves the session model at the start of every launch: record the scope it runs in.
      resolveSessionModel: () => {
        seen.push(currentLaunchScope())
        return undefined
      },
      logger: componentContext().logger,
    })
    return { runtime, seen }
  }

  test("#given a reconcile-style launch with no trigger snapshot #when the runner resolves its facts #then it runs in a scope of its own run's conversations", async () => {
    // given
    const { runtime, seen } = await runtimeSeeingScopes("agent-scope-plain")
    const reserved = await runtime.store.tryReserve({
      trigger: "manual",
      conversationIds: ["conversation-a"],
      snapshots: [],
    })
    if (reserved.status !== "active") throw new Error("expected an active manual reservation")

    // when
    await runtime.launch(reserved.run)

    // then
    expect(seen).toEqual([{ conversationIds: ["conversation-a"] }])
  }, 30_000)

  test("#given a launch for conversation A started inside session B's trigger scope #when the runner resolves its facts #then it never sees B's snapshot", async () => {
    // given: B's trigger scope carries B's snapshot (a queued follow-up for A is launched from inside it)
    const { runtime, seen } = await runtimeSeeingScopes("agent-scope-nested")
    const reserved = await runtime.store.tryReserve({
      trigger: "manual",
      conversationIds: ["conversation-a"],
      snapshots: [],
    })
    if (reserved.status !== "active") throw new Error("expected an active manual reservation")
    const sessionB = {
      conversationIds: ["conversation-b"],
      snapshot: {
        modelRegistry: undefined,
        sessionModel: { provider: "b", id: "b-model" },
        agentDir: "/B",
      },
    }

    // when
    await withLaunchScope(sessionB, () => runtime.launch(reserved.run))

    // then
    expect(seen).toEqual([{ conversationIds: ["conversation-a"] }])
  }, 30_000)
})
