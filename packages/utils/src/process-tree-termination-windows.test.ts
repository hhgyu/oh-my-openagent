import { afterEach, expect, spyOn, test, mock } from "bun:test"
import * as childProcess from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventEmitter } from "node:events"
import { executeHookCommand } from "./command-executor/execute-hook-command"
import { createDefaultProcessKiller } from "./process-sweep/exec"
import { runProcessFamilySweep } from "./process-sweep/family-sweeper"
import { terminateProcessTree } from "./process-tree-termination"
import * as handles from "./process-sweep/win32-process-handle"
import { signalWindowsTree, windowsTaskkillArgs } from "./windows-taskkill-args"

// #11006: Windows never rewrites ParentProcessId, so taskkill /T also ends an older unrelated process that names a
// recycled parent PID. The tree is read once and only descendants created after their parent are signalled.
const ROOT = 2_147_480_001 // not a live PID here, so the forced pass is skipped and nothing real is signalled
const PROCESS_ROWS = [
  `${ROOT} 4 200 node.exe`,
  `5001 ${ROOT} 300 bash.exe`,
  `5002 ${ROOT} 100 older-unrelated.exe`,
].join("\r\n")

afterEach(() => mock.restore())

const SLOW_LISTING_MS = 300

// Both listing forms take SLOW_LISTING_MS: the synchronous one holds the thread, the asynchronous one a timer.
function mockSlowListing(rows: () => string): void {
  spyOn(childProcess, "spawnSync").mockImplementation(((command: string) => {
    if (command !== "powershell.exe") throw new Error(`unexpected spawnSync ${command}`)
    const until = Date.now() + SLOW_LISTING_MS
    while (Date.now() < until) {}
    return { status: 0, stdout: rows(), stderr: "", pid: 0, output: [], signal: null }
  }) as unknown as typeof childProcess.spawnSync)
  spyOn(childProcess, "execFile").mockImplementation(((
    command: string,
    _args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string) => void,
  ) => {
    if (command !== "powershell.exe") throw new Error(`unexpected execFile ${command}`)
    setTimeout(() => callback(null, rows()), SLOW_LISTING_MS)
  }) as unknown as typeof childProcess.execFile)
}

test("#given a slow Windows process listing #when taskkill arguments are planned #then the event loop keeps running", async () => {
  // given
  mockSlowListing(() => PROCESS_ROWS)
  const order: string[] = []
  const timer = new Promise<void>((resolveTimer) =>
    setTimeout(() => {
      order.push("timer")
      resolveTimer()
    }, 0),
  )

  // when
  const planned = Promise.resolve(windowsTaskkillArgs(ROOT, true)).then((args) => {
    order.push("listing")
    return args
  })

  // then
  const [args] = await Promise.all([planned, timer])
  expect(args).toEqual(["/F", "/PID", String(ROOT), "/PID", "5001"])
  expect(order).toEqual(["timer", "listing"])
})

test("#given a slow Windows process listing #when a hook times out #then the timeout result does not wait for the tree kill", async () => {
  // given
  const realSpawn = childProcess.spawn
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")
  let hook: childProcess.ChildProcess | undefined
  const order: string[] = []
  let taskkillArgs: string[] = []
  let onTaskkill: () => void = () => {}
  const taskkillRan = new Promise<void>((resolveTaskkill) => (onTaskkill = resolveTaskkill))
  mockSlowListing(() => `${hook?.pid} 4 200 cmd.exe`)
  const release = mock(() => undefined)
  const released = Promise.withResolvers<void>()
  const releaseRoot = mock(() => released.resolve())
  let pins = 0
  spyOn(handles, "holdProcess").mockImplementation(async (pid) => ({
    pid,
    creationTicks: 200n,
    exitTicks: () => null,
    release: ++pins === 1 ? releaseRoot : release,
  }))
  spyOn(childProcess, "spawn").mockImplementation(((command: string, ...rest: unknown[]) => {
    if (command !== "taskkill") {
      hook = Reflect.apply(realSpawn, childProcess, [command, ...rest])
      return hook
    }
    order.push("taskkill")
    taskkillArgs = Array.isArray(rest[0]) ? rest[0] : []
    const killer = new EventEmitter()
    queueMicrotask(() => {
      expect(release).not.toHaveBeenCalled()
      expect(releaseRoot).not.toHaveBeenCalled()
      killer.emit("close", 0)
      onTaskkill()
    })
    return killer
  }) as unknown as typeof childProcess.spawn)
  Object.defineProperty(process, "platform", { value: "win32" })
  try {
    // when
    const result = await executeHookCommand(`"${process.execPath}" -e "setTimeout(() => {}, 1000)"`, "", tmpdir(), {
      timeoutMs: 20,
    })
    order.push("result")
    let breaker: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all([taskkillRan, released.promise]),
      new Promise<never>((_, reject) => {
        breaker = setTimeout(() => reject(new Error("waited 5s for the tree kill, taskkill never ran")), 5_000)
      }),
    ]).finally(() => clearTimeout(breaker))

    // then
    expect(result.exitCode).toBe(124)
    expect(order).toEqual(["result", "taskkill"])
    expect(taskkillArgs).toEqual(["/F", "/PID", String(hook?.pid)])
    expect(releaseRoot).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
  } finally {
    if (realPlatform) Object.defineProperty(process, "platform", realPlatform)
    hook?.kill()
  }
})

const FAILED_LISTING = { error: new Error("listing unavailable") }

function mockExecFile(
  listing: { error: Error; stdout?: string } | { stdout: string },
  taskkillCalls: string[][],
): void {
  spyOn(childProcess, "execFile").mockImplementation(((
    command: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string) => void,
  ) => {
    if (command === "powershell.exe") {
      if ("error" in listing) callback(listing.error, listing.stdout ?? "")
      else callback(null, listing.stdout)
      return
    }
    if (command !== "taskkill.exe") throw new Error(`unexpected execFile ${command}`)
    taskkillCalls.push(args)
    callback(null, "")
  }) as unknown as typeof childProcess.execFile)
}

test("a failed Windows process listing authorizes neither graceful nor forced tree termination", async () => {
  mockExecFile(FAILED_LISTING, [])
  expect(await Promise.all([windowsTaskkillArgs(ROOT, false), windowsTaskkillArgs(ROOT, true)])).toEqual([[], []])
})

test.each(["", "bad output", `${ROOT} 4 0 node.exe`, `${ROOT} 4 200`, `${ROOT} 4 200 a.exe\n${ROOT} 4 210 b.exe`])(
  "an unusable Windows census cannot authorize signalling the root: %s",
  async (stdout) => {
    mockExecFile({ stdout }, [])
    expect(await windowsTaskkillArgs(ROOT, true)).toEqual([])
  },
)

test.each([199n, 200n])("a replacement process is spared before dispatch for initial FILETIME %s", async (expected) => {
  mockExecFile({ stdout: PROCESS_ROWS }, [])
  const released: number[] = []
  spyOn(handles, "holdProcess").mockImplementation(async (pid) => ({
    pid,
    creationTicks: pid === ROOT ? 200n : 400n,
    exitTicks: () => null,
    release: () => {
      released.push(pid)
    },
  }))
  const dispatch = mock(async () => undefined)
  expect(await signalWindowsTree(ROOT, true, dispatch, expected)).toBe(false)
  expect(dispatch).not.toHaveBeenCalled()
  expect(released).toEqual(expected === 199n ? [] : [ROOT, 5001])
})

test("#given a failed Windows process listing #when the family sweep ends a live target #then it reports a failure, never a kill, and runs no taskkill", async () => {
  // given: a live target whose tree cannot be listed
  const target = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000_000)"], {
    stdio: "ignore",
    windowsHide: true,
  })
  const stampDir = mkdtempSync(join(tmpdir(), "omo-win-sweep-"))
  const taskkillCalls: string[][] = []
  try {
    const pid = target.pid
    if (pid === undefined) throw new Error("the target process did not start")
    mockExecFile(FAILED_LISTING, taskkillCalls)

    // when
    const result = await runProcessFamilySweep(
      {
        familyLabel: "windows test family",
        stampFile: join(stampDir, "stamp"),
        collect: async () => ({ candidates: [{ pid }], killList: [{ pid }], spared: [] }),
      },
      { force: true, graceMs: 0, killer: createDefaultProcessKiller("win32", [{ pid, creationFileTime: "200" }]) },
    )

    // then
    expect(result.killed).toEqual([])
    expect(result.failed.map(({ pid: failedPid, stage }) => [failedPid, stage])).toEqual([[pid, "terminate"]])
    expect(taskkillCalls).toEqual([])
  } finally {
    target.kill()
    rmSync(stampDir, { recursive: true, force: true })
  }
})

test("#given PID reuse between Windows signals #then escalation never targets the replacement tree", async () => {
  // given
  const taskkillCalls: string[][] = []
  mockExecFile(
    {
      get stdout() {
        return taskkillCalls.length ? `${ROOT} 4 400 node.exe\n5003 ${ROOT} 500 bash.exe` : PROCESS_ROWS
      },
    },
    taskkillCalls,
  )
  const root = { pid: ROOT, creationTicks: 200n, exitTicks: () => null, release: mock(() => undefined) }
  spyOn(handles, "holdProcess").mockImplementation(async (pid) => ({
    ...root,
    pid,
    creationTicks: taskkillCalls.length ? (pid === ROOT ? 400n : 500n) : pid === ROOT ? 200n : 300n,
  }))
  spyOn(process, "kill").mockImplementation(() => true)

  // when
  await terminateProcessTree(ROOT, {
    childClosed: Promise.resolve(),
    graceMs: 0,
    platform: "win32",
    waitMs: 0,
    windowsRoot: Promise.resolve(root),
  })

  // then
  expect(taskkillCalls).toEqual([["/PID", String(ROOT), "/PID", "5001"]])
})

function mockHeldProcesses(ticksOf: (pid: number) => bigint, exitOf: (pid: number) => bigint | null = () => null) {
  const root = { pid: ROOT, creationTicks: 200n, exitTicks: () => exitOf(ROOT), release: mock(() => undefined) }
  spyOn(handles, "holdProcess").mockImplementation(async (pid) => ({
    pid,
    creationTicks: ticksOf(pid),
    exitTicks: () => exitOf(pid),
    release: () => undefined,
  }))
  spyOn(process, "kill").mockImplementation(() => true)
  return root
}

const terminateWith = (root: handles.HeldProcess) =>
  terminateProcessTree(ROOT, {
    childClosed: Promise.resolve(),
    graceMs: 0,
    platform: "win32",
    waitMs: 0,
    windowsRoot: Promise.resolve(root),
  })

test.each([
  { stdout: `${ROOT} 4 invalid services.exe` },
  { stdout: `${ROOT} 4 200 services.exe\nbad output` },
  { stdout: `${ROOT} 4 200 node.exe\n${process.pid} ${ROOT} 300 bun.exe\nbad output` },
  { ...FAILED_LISTING, stdout: `${ROOT} 4 200 services.exe` },
])("#given a refused root in a malformed census #then it is never signalled: %j", async (listing) => {
  // given
  const calls: string[][] = []
  mockExecFile(listing, calls)
  const root = mockHeldProcesses(() => 200n)

  // when
  await terminateWith(root)

  // then
  expect(calls).toEqual([])
})

test.each([FAILED_LISTING, { stdout: "bad output" }])(
  "#given a failed census %j #then only the still-pinned root can be signalled",
  async (listing) => {
    // given
    const calls: string[][] = []
    mockExecFile(listing, calls)
    const root = mockHeldProcesses(() => (calls.length ? 400n : 200n))

    // when
    await terminateWith(root)

    // then
    expect(calls).toEqual([["/PID", String(ROOT)]])
  },
)

test("#given a root that exits gracefully with a live child #then the child is forced inside the root's lifetime only", async () => {
  // given
  const taskkillCalls: string[][] = []
  mockExecFile(
    {
      get stdout() {
        return taskkillCalls.length
          ? `5001 ${ROOT} 300 bash.exe\n5003 ${ROOT} 400 late-reuse.exe`
          : `${ROOT} 4 200 node.exe\n5001 ${ROOT} 300 bash.exe`
      },
    },
    taskkillCalls,
  )
  const rootRef = mockHeldProcesses(
    (pid) => (pid === ROOT ? 200n : pid === 5001 ? 300n : 400n),
    (pid) => (pid === ROOT && taskkillCalls.length ? 350n : null),
  )

  // when
  await terminateWith({ ...rootRef, exitTicks: () => (taskkillCalls.length ? 350n : null) })

  // then
  expect(taskkillCalls).toEqual([
    ["/PID", String(ROOT), "/PID", "5001"],
    ["/F", "/PID", "5001"],
  ])
})

test.each(["before", "during", "sibling gone"])(
  "#given a child born during grace #when its parent exits %s enumeration #then a fresh census finds it",
  async (phase) => {
    const calls: string[][] = []
    let exited = false
    mockExecFile(
      {
        get stdout() {
          if (!calls.length) return `${ROOT} 4 200 node.exe`
          exited = true
          return (phase === "sibling gone" ? `5002 ${ROOT} 310 node.exe\n` : "") + `5001 ${ROOT} 300 node.exe`
        },
      },
      calls,
    )
    const root = mockHeldProcesses(
      (pid) => (pid === ROOT ? 200n : 300n),
      (pid) => (pid === ROOT && (exited || (phase !== "during" && calls.length)) ? 350n : null),
    )
    if (phase === "sibling gone") {
      spyOn(handles, "holdProcess").mockImplementation(async (pid) =>
        pid === 5002
          ? null
          : {
              ...root,
              pid,
              creationTicks: pid === ROOT ? 200n : 300n,
              exitTicks: () => null,
            },
      )
    }
    await terminateWith(root)
    expect(calls).toEqual([
      ["/PID", String(ROOT)],
      ["/F", "/PID", "5001"],
    ])
  },
)

test("#given a grandchild orphaned by its exited parent #then the recorded identity is confirmed and forced", async () => {
  // given
  const taskkillCalls: string[][] = []
  mockExecFile(
    {
      get stdout() {
        return taskkillCalls.length
          ? `5002 5001 310 grandchild.exe`
          : `${ROOT} 4 200 node.exe\n5001 ${ROOT} 300 bash.exe\n5002 5001 310 grandchild.exe`
      },
    },
    taskkillCalls,
  )
  const rootRef = mockHeldProcesses(
    (pid) => (pid === ROOT ? 200n : pid === 5001 ? 300n : 310n),
    (pid) => (pid !== 5002 && taskkillCalls.length ? 350n : null),
  )

  // when
  await terminateWith({ ...rootRef, exitTicks: () => (taskkillCalls.length ? 350n : null) })

  // then
  expect(taskkillCalls.at(-1)).toEqual(["/F", "/PID", "5002"])
})

test("#given a recycled descendant PID after a graceful exit #then it is not forced", async () => {
  // given
  const taskkillCalls: string[][] = []
  mockExecFile(
    {
      get stdout() {
        return taskkillCalls.length ? "5002 5001 310 other.exe" : `${ROOT} 4 200 node.exe\n5002 ${ROOT} 310 child.exe`
      },
    },
    taskkillCalls,
  )
  const rootRef = mockHeldProcesses((pid) => (pid === ROOT ? 200n : taskkillCalls.length ? 900n : 310n))

  // when
  await terminateWith({ ...rootRef, exitTicks: () => (taskkillCalls.length ? 350n : null) })

  // then
  expect(taskkillCalls).toEqual([["/PID", String(ROOT), "/PID", "5002"]])
})

function mockHookSpawns(taskkillClose: (killer: EventEmitter) => void) {
  const realSpawn = childProcess.spawn
  const state: { hook?: childProcess.ChildProcess; taskkillCalls: string[][] } = { taskkillCalls: [] }
  spyOn(childProcess, "spawn").mockImplementation(((command: string, ...rest: unknown[]) => {
    if (command !== "taskkill") {
      state.hook = Reflect.apply(realSpawn, childProcess, [command, ...rest])
      return state.hook
    }
    state.taskkillCalls.push(Array.isArray(rest[0]) ? rest[0] : [])
    const killer = new EventEmitter()
    queueMicrotask(() => taskkillClose(killer))
    return killer
  }) as unknown as typeof childProcess.spawn)
  return state
}

async function timeOutHook(): Promise<void> {
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", { value: "win32" })
  try {
    await executeHookCommand(`"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, "", tmpdir(), { timeoutMs: 20 })
    await new Promise((resolveTick) => setTimeout(resolveTick, 400))
  } finally {
    if (realPlatform) Object.defineProperty(process, "platform", realPlatform)
  }
}

test.each([
  ["a nonzero exit", (killer: EventEmitter) => killer.emit("close", 128, null)],
  ["a timeout", (killer: EventEmitter) => killer.emit("close", null, "SIGTERM")],
])(
  "#given taskkill ends with %s #when a hook times out #then the direct child is still stopped",
  async (_name, close) => {
    // given
    const state = mockHookSpawns(close)
    mockExecFile(
      {
        get stdout() {
          return `${state.hook?.pid} 4 200 cmd.exe`
        },
      },
      [],
    )
    spyOn(handles, "holdProcess").mockImplementation(async (pid) => ({
      pid,
      creationTicks: 200n,
      exitTicks: () => null,
      release: () => undefined,
    }))

    // when
    await timeOutHook()

    // then
    expect(state.taskkillCalls).toEqual([["/F", "/PID", String(state.hook?.pid)]])
    expect(state.hook?.signalCode ?? state.hook?.exitCode).not.toBeNull()
  },
)

test("#given the hook PID is reused before the tree kill #then taskkill is never dispatched against the replacement", async () => {
  // given
  const state = mockHookSpawns((killer) => killer.emit("close", 0, null))
  mockExecFile(
    {
      get stdout() {
        return `${state.hook?.pid} 4 200 cmd.exe`
      },
    },
    [],
  )
  let holds = 0
  spyOn(handles, "holdProcess").mockImplementation(async (pid) => ({
    pid,
    creationTicks: ++holds === 1 ? 200n : 900n,
    exitTicks: () => null,
    release: () => undefined,
  }))

  // when
  await timeOutHook()

  // then
  expect(holds).toBeGreaterThan(1)
  expect(state.taskkillCalls).toEqual([])
})
