import { afterEach, describe, expect, test } from "bun:test"

import { openTaskHostSession } from "../runners/rpc-host/open-session"
import type { HostSessionOpenInput } from "../runners/rpc-host/session-transport"
import { buildChildArgs } from "../runners/rpc/spawn"
import type { RpcRunnerSpec } from "../runners/types"
import { createTaskRecord, type TaskRecord } from "../state"
import { createTaskRecordStore } from "../store"
import { categoryPlanner, cleanupProjects, makeHandle, settings, tempProject } from "./__fixtures__/manager-fakes"
import { createTaskManager } from "./manager"
import { childToolPolicy } from "./manager-helpers"

afterEach(cleanupProjects)

// Respawns a persisted process child and returns the spec its RPC backend is asked to start.
async function respawnedSpec(policy: Partial<TaskRecord>, sessionPath: string | undefined): Promise<RpcRunnerSpec> {
  const project = tempProject()
  const store = createTaskRecordStore({ project_dir: project })
  const record: TaskRecord = {
    ...createTaskRecord(
      {
        parent_session_id: "parent-policy",
        root_session_id: "parent-policy",
        depth: 1,
        execution_mode: "process",
        model: "fake-model",
        notify_on_terminal: false,
      },
      Date.parse("2026-09-07T00:00:00.000Z"),
    ),
    host_pid: 7001,
    spawn_spec: { version: 1, cwd: project, prompt: "resume pending work" },
    ...policy,
  }
  store.save(record)
  let started: RpcRunnerSpec | undefined
  const handle = makeHandle(record.task_id).handle
  const runner = { start: async () => handle, resume: async () => handle }
  const manager = createTaskManager({
    store,
    runners: { "in-process": runner, process: runner },
    rpcRespawnRunner: {
      start: async (spec: RpcRunnerSpec) => {
        started = spec
        throw new Error("captured")
      },
    },
    planner: categoryPlanner(),
    config: settings(),
    cwd: project,
    hostPid: 7001,
  })
  await manager.respawn(record, sessionPath)
  if (started === undefined) throw new Error("the RPC backend was never asked to start")
  return started
}

async function hostOpenRequest(spec: RpcRunnerSpec): Promise<HostSessionOpenInput> {
  let request: HostSessionOpenInput | undefined
  await openTaskHostSession({
    client: {
      open: async (input) => {
        request = input
        return { attached: true } as Awaited<ReturnType<Parameters<typeof openTaskHostSession>[0]["client"]["open"]>>
      },
    },
    spec,
    sessionPath: "/tmp/policy-session.jsonl",
  })
  if (request === undefined) throw new Error("the host was never asked to open")
  return request
}

describe.each([
  ["fresh", undefined],
  ["resumed", "/tmp/policy-session.jsonl"],
] as const)("%s respawn of a process child with a tool policy", (_name, sessionPath) => {
  test("#given persisted denied tools #when respawned #then the argv and the host open still deny them", async () => {
    // given / when
    const spec = await respawnedSpec({ tool_deny: ["write", "apply_patch"] }, sessionPath)

    // then
    const args = buildChildArgs(spec)
    expect(args[args.indexOf("--exclude-tools") + 1]).toBe("write,apply_patch")
    expect((await hostOpenRequest(spec)).persona).toEqual({ excludeTools: ["write", "apply_patch"] })
  })

  test.each(["write", "edit"])(
    "#given a record from before apply_patch followed a %s deny #when respawned #then the child is denied apply_patch too",
    async (denied) => {
      // given / when
      const spec = await respawnedSpec({ tool_deny: [denied] }, sessionPath)

      // then
      const args = buildChildArgs(spec)
      expect(args[args.indexOf("--exclude-tools") + 1]).toBe(`${denied},apply_patch`)
      expect((await hostOpenRequest(spec)).persona).toEqual({ excludeTools: [denied, "apply_patch"] })
    },
  )

  test("#given a record with no denied list #when respawned #then none is made up", async () => {
    // given / when
    const spec = await respawnedSpec({}, sessionPath)

    // then
    expect(spec.toolDenylist).toBeUndefined()
  })

  test.each([
    { allow: ["read", "grep"], argv: ["--tools", "read,grep"], tools: ["read", "grep"] },
    // An empty allowlist is the strictest policy there is, not the absence of one.
    { allow: [], argv: ["--no-tools"], tools: [] },
  ])(
    "#given a persisted allowlist of $tools #when respawned #then the child is limited to it",
    async ({ allow, argv, tools }) => {
      // given / when
      const spec = await respawnedSpec({ tool_allow: allow }, sessionPath)

      // then
      expect(buildChildArgs(spec).slice(-argv.length)).toEqual([...argv])
      expect((await hostOpenRequest(spec)).persona).toEqual({ tools })
    },
  )

  test("#given a restricted team member #when respawned #then it keeps the tool it reports with", async () => {
    // given / when
    const spec = await respawnedSpec({ tool_allow: ["read"], team_role: "member" }, sessionPath)

    // then
    expect(spec.toolAllowlist).toEqual(["read", "task_send"])
  })

  test("#given a restricted in-process member record #when its spec is rebuilt #then the allowlist stays the stored one", () => {
    // given: an in-process host binds task_send itself and approves the stored allowlist only
    const record: TaskRecord = {
      ...createTaskRecord(
        {
          parent_session_id: "parent-policy",
          root_session_id: "parent-policy",
          depth: 1,
          execution_mode: "in-process",
          model: "fake-model",
          notify_on_terminal: false,
        },
        Date.parse("2026-09-07T00:00:00.000Z"),
      ),
      tool_allow: ["read"],
      team_role: "member",
    }

    // when / then
    expect(childToolPolicy(record).toolAllowlist).toEqual(["read"])
  })
})
