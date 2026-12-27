import { log } from "@oh-my-opencode/utils"
import { processOwnerProbe, readChildStatus, type OwnerProbe } from "@oh-my-opencode/isolation-core"
import { needsCrashSalvage, salvageCrashedIsolation, sweepIsolations } from "../isolation"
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

export async function reclaimIsolations(context: LifecycleContext): Promise<void> {
  const runtime = context.isolation
  if (runtime === undefined) return
  const probe = context.isolationProbe ?? processOwnerProbe
  const records = context.store.list().records
  for (const record of records) {
    if (!needsCrashSalvage(record, (candidate) => TERMINAL_STATUSES.has(candidate.status))) continue
    try {
      if (!(await childEnded(context, record, probe))) continue
      await salvageCrashedIsolation({ runtime, stateDir: context.store.stateDir, mutate: context.store.mutate }, record)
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
