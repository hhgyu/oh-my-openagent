import { randomUUID } from "node:crypto"

import { log } from "@oh-my-opencode/utils"
import { processOwnerProbe, readChildStatus, type OwnerProbe } from "@oh-my-opencode/isolation-core"
import { needsCrashSalvage, salvageCrashedIsolation, sweepIsolations, type IsolationRuntime } from "../isolation"
import type { TaskRecord } from "../state"
import { TERMINAL_STATUSES, type LifecycleContext } from "./context"

// A stopped task's child may still be writing; its work is captured once it is known to have ended.
async function childEnded(context: LifecycleContext, record: TaskRecord, probe: OwnerProbe): Promise<boolean> {
  if (record.isolation === undefined) return false
  const hostSession = record.host_session
  const hostSessionAlive =
    probe.hostSessionAlive?.bind(probe) ??
    (async () => {
      if (hostSession === undefined) return "unknown"
      const liveness = await context.hostSessionProbe.sessionLiveness(hostSession)
      return liveness === "live" ? "alive" : liveness === "gone" ? "dead" : "unknown"
    })
  const status = await readChildStatus(
    record.isolation.base_dir,
    { pidAlive: (pid, identity) => probe.pidAlive(pid, identity), hostSessionAlive },
    context.hostPid,
  )
  return status === "dead"
}

const terminal = (record: TaskRecord) => TERMINAL_STATUSES.has(record.status)

// The claim on a record cannot tell two sessions of one process apart.
const capturing = new Set<string>()

/** Takes the record's takeover claim, so only one of two sessions starting together captures. */
function claimSalvage(context: LifecycleContext, observed: TaskRecord): TaskRecord | undefined {
  const claim = randomUUID()
  const record = context.store.mutate(observed.task_id, (fresh) => {
    const owner = fresh.host_pid
    if (fresh.residency_claim !== observed.residency_claim || !needsCrashSalvage(fresh, terminal)) return fresh
    if (owner !== undefined && owner !== context.hostPid && context.signaller.isAlive(owner)) return fresh
    return { ...fresh, host_pid: context.hostPid, residency_claim: claim }
  })
  return record?.residency_claim === claim ? record : undefined
}

function releaseSalvage(context: LifecycleContext, observed: TaskRecord, claimed: TaskRecord): void {
  context.store.mutate(observed.task_id, (fresh) => {
    if (fresh.residency_claim !== claimed.residency_claim) return fresh
    const { host_pid: _host, residency_claim: _claim, ...rest } = fresh
    return {
      ...rest,
      ...(observed.host_pid === undefined ? {} : { host_pid: observed.host_pid }),
      ...(observed.residency_claim === undefined ? {} : { residency_claim: observed.residency_claim }),
    }
  })
}

async function salvageClaimed(context: LifecycleContext, runtime: IsolationRuntime, observed: TaskRecord) {
  const key = `${context.store.stateDir}\0${observed.task_id}`
  if (capturing.has(key)) return
  const claimed = claimSalvage(context, observed)
  if (claimed === undefined) return
  capturing.add(key)
  try {
    await salvageCrashedIsolation({ runtime, stateDir: context.store.stateDir, mutate: context.store.mutate }, claimed)
  } finally {
    capturing.delete(key)
    releaseSalvage(context, observed, claimed)
  }
}

export async function reclaimIsolations(context: LifecycleContext): Promise<void> {
  const runtime = context.isolation
  if (runtime === undefined) return
  const probe = context.isolationProbe ?? processOwnerProbe
  const records = context.store.list().records
  for (const record of records) {
    if (!needsCrashSalvage(record, terminal)) continue
    try {
      if (!(await childEnded(context, record, probe))) continue
      await salvageClaimed(context, runtime, record)
    } catch (error) {
      log("senpi-task isolation crash salvage failed", { taskId: record.task_id, error: String(error) })
    }
  }
  try {
    await sweepIsolations(runtime, context.store.list().records, probe)
  } catch (error) {
    log("senpi-task isolation sweep failed", { error: String(error) })
  }
}
