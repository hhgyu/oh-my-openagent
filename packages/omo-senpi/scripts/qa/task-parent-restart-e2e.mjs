#!/usr/bin/env bun

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { runSenpiInstaller } from "../../src/install/install-senpi.ts"
import { createSandbox } from "./drive.mjs"
import {
  findCommand,
  parseArgs,
  teardownRestart,
  waitForFileEventCommand,
  waitForState,
  writeArtifact,
} from "./task-parent-restart-runtime.mjs"
import { bash, childSessionText, findTaskByName, seedResumeProject, startResumeRun } from "./resume-e2e-runtime.mjs"
import { CONTINUATION_MARKER, MIDTURN_CONTINUED_TOKEN, resumeOmoConfig } from "./task-resume-e2e-scenarios.mjs"
import { startMockCompletionsServer } from "./mock-completions-server.mjs"
import { writeHttpModels } from "./task-host-e2e-shards-index-live-support.mjs"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, "../../../..")
const mockProviderEntry = join(scriptDir, "task-resume-e2e-mock-provider.ts")
const DEFAULT_TIMEOUT_MS = 45_000

const text = (value) => ({ type: "text", text: value })
const spawnBackground = (prompt, name) => ({
  type: "tool_call",
  name: "task",
  arguments: { category: "mockcat", prompt, run_in_background: true, name },
})

function crashRunScript(sentinel) {
  return {
    parentSteps: [
      spawnBackground("midturn-child parent restart unit", "restartchild"),
      bash(waitForFileEventCommand(sentinel)),
      text("first parent should be killed before this text"),
    ],
  }
}

function replacementRunScript(sentinel) {
  return {
    parentSteps: [bash(waitForFileEventCommand(sentinel)), text("replacement parent settled")],
  }
}

function recordOutcome(record, sessionText) {
  if (record.status === "completed") {
    return { kind: sessionText.includes(MIDTURN_CONTINUED_TOKEN) ? "continued" : "missing-continuation", record }
  }
  if (record.status === "lost" || record.status === "error") return { kind: record.status, record }
  return undefined
}

function childTranscript(sandbox, record) {
  const path = record.host_session?.session_path
  return path && existsSync(path) ? readFileSync(path, "utf8") : childSessionText(sandbox, record.task_id)
}

async function runScenario(options) {
  if (options.evidenceDir === undefined) throw new Error("--evidence-dir is required")
  const senpiBin = findCommand("senpi")
  const sandbox = createSandbox()
  const stateAbort = new AbortController()
  const firstSentinel = join(sandbox.root, "first-parent-release")
  const secondSentinel = join(sandbox.root, "second-parent-release")
  const runs = []
  let interrupted = false
  let finished = false
  const provider = startMockCompletionsServer({
    steps: (request) => {
      const last = request.messages?.at(-1)
      const continuation =
        runs.length === 2 &&
        last?.role === "user" &&
        [CONTINUATION_MARKER, "The user stopped the previous turn and has now resumed."].some((marker) =>
          JSON.stringify(last.content).includes(marker),
        )
      return [
        { type: "tool_call", name: "read", arguments: { path: "mock-script.json" } },
        {
          type: "text",
          text: "unexpected uninterrupted response",
          releaseWhen: () => finished,
          releaseTimeoutMs: 120_000,
        },
        { type: "text", text: continuation ? MIDTURN_CONTINUED_TOKEN : "missing continuation" },
      ]
    },
    onRequest: (request) => {
      if (request.messages?.some((m) => m.role === "tool")) interrupted = true
    },
    requestLogPath: join(sandbox.root, "child-requests.jsonl"),
  })
  const summary = {
    pluginMode: options.pluginPath === undefined ? "fresh-source-install" : "explicit-plugin",
    pluginPath: options.pluginPath ?? join(repoRoot, "packages", "omo-senpi", "plugin"),
    taskId: undefined,
    initialParentPid: undefined,
    replacementParentPid: undefined,
    outcome: undefined,
    errorMessage: undefined,
    cleanup: undefined,
  }

  try {
    const config = resumeOmoConfig({ default_execution_mode: "process" })
    seedResumeProject(sandbox, {
      ...config,
      categories: { mockcat: { ...config.categories.mockcat, model: "omo-http/mock-1" } },
    })
    writeHttpModels(sandbox, await provider.ready)
    if (options.pluginPath === undefined) {
      await runSenpiInstaller({ agentDir: sandbox.agentDir, homeDir: sandbox.homeDir, repoRoot })
    } else {
      const settingsPath = join(sandbox.agentDir, "settings.json")
      const settings = JSON.parse(readFileSync(settingsPath, "utf8"))
      settings.packages = [options.pluginPath]
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`)
    }

    const initialRecordPromise = waitForState(
      sandbox.root,
      () => findTaskByName(sandbox, "restartchild"),
      (record) => {
        if (record?.status === "error" || record?.status === "lost")
          throw new Error(record.error_message ?? record.status)
        return (
          record?.status === "running" &&
          interrupted &&
          /"role"\s*:\s*"assistant"/.test(childTranscript(sandbox, record))
        )
      },
      DEFAULT_TIMEOUT_MS,
      stateAbort.signal,
    )
    const firstRun = startResumeRun({
      senpiBin,
      sandbox,
      mockProviderEntry,
      script: crashRunScript(firstSentinel),
    })
    runs.push(firstRun)
    summary.initialParentPid = firstRun.pid

    const initialRecord = await initialRecordPromise
    if (initialRecord.execution_mode !== "process") throw new Error("expected a process child")
    summary.executionMode = initialRecord.execution_mode
    summary.taskId = initialRecord.task_id
    firstRun.kill()
    const firstResult = await firstRun.completion
    if (firstResult.status !== null) throw new Error(`first parent was not hard-killed: ${firstResult.status}`)

    const outcomePromise = waitForState(
      sandbox.root,
      () => {
        const record = findTaskByName(sandbox, "restartchild")
        if (record === undefined) return undefined
        return recordOutcome(record, childTranscript(sandbox, record))
      },
      (value) => value !== undefined,
      DEFAULT_TIMEOUT_MS,
      stateAbort.signal,
    )
    const secondRun = startResumeRun({
      senpiBin,
      sandbox,
      mockProviderEntry,
      script: replacementRunScript(secondSentinel),
      sessionId: initialRecord.parent_session_id,
    })
    runs.push(secondRun)
    summary.replacementParentPid = secondRun.pid

    const outcome = await outcomePromise
    summary.outcome = outcome.kind
    summary.errorMessage = outcome.record.error_message
    writeFileSync(secondSentinel, "release\n")
    const secondResult = await secondRun.completion
    if (secondResult.status !== 0) {
      throw new Error(`replacement parent failed with status ${String(secondResult.status)}: ${secondResult.stderr}`)
    }

    const transcript = [
      "FIRST PARENT STDOUT",
      firstResult.stdout,
      "FIRST PARENT STDERR",
      firstResult.stderr,
      "REPLACEMENT PARENT STDOUT",
      secondResult.stdout,
      "REPLACEMENT PARENT STDERR",
      secondResult.stderr,
      "FINAL CHILD SESSION",
      childTranscript(sandbox, initialRecord),
    ].join("\n")
    writeArtifact(join(options.evidenceDir, "parent-restart-transcript.txt"), transcript)

    if (outcome.kind !== "continued") {
      throw new Error(outcome.record.error_message ?? `task ended with ${outcome.record.status}`)
    }
    if (outcome.record.task_id !== initialRecord.task_id) throw new Error("task id changed across parent restart")
  } catch (error) {
    summary.scenarioError = String(error)
    throw error
  } finally {
    finished = true
    stateAbort.abort()
    summary.cleanup = await teardownRestart({ ...sandbox, home: sandbox.homeDir, bin: senpiBin }, runs, provider)
    const { errors, removalSafe, leakedPids, sandboxRemoved } = summary.cleanup
    try {
      writeArtifact(join(options.evidenceDir, "parent-restart-summary.json"), `${JSON.stringify(summary, null, 2)}\n`)
    } catch (error) {
      errors.push(String(error))
    }
    if (errors.length || !removalSafe || leakedPids.length || !sandboxRemoved) {
      const message = `cleanup failed: ${JSON.stringify(summary.cleanup)}`
      if (summary.scenarioError === undefined) throw new Error(message)
      console.error(message)
    }
  }

  console.log(`PASS parent_restart_process_child_recovered task=${summary.taskId}`)
}

function runSelfTest() {
  const parsed = parseArgs(["--evidence-dir", "./evidence", "--plugin-path", "./plugin"])
  if (parsed.evidenceDir !== resolve("./evidence")) throw new Error("evidence path parsing failed")
  if (parsed.pluginPath !== resolve("./plugin")) throw new Error("plugin path parsing failed")
  for (const [status, transcript, expected] of [
    ["running", MIDTURN_CONTINUED_TOKEN, undefined],
    ["completed", MIDTURN_CONTINUED_TOKEN, "continued"],
    ["completed", "", "missing-continuation"],
    ["lost", MIDTURN_CONTINUED_TOKEN, "lost"],
    ["error", MIDTURN_CONTINUED_TOKEN, "error"],
  ]) {
    if (recordOutcome({ status }, transcript)?.kind !== expected) {
      throw new Error(`outcome classification failed: ${status}`)
    }
  }
}

const options = parseArgs(process.argv.slice(2))
if (options.selfTest) {
  runSelfTest()
  console.log("SELF-TEST OK")
} else {
  await runScenario(options)
}
