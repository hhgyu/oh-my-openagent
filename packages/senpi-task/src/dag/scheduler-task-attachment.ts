import type { TaskStatus } from "../state"
import type { OwnedStartResult } from "./owner"
import { dagNodeTaskAttachedEvent, dagNodeTransitionedEvent } from "./events"
import {
  deferredSignal,
  errorMessage,
  nodeError,
  TERMINAL_NODE_STATES,
  nodeById,
  transition,
  type SchedulerContext,
  type AttachedTask,
} from "./scheduler-context"
import type { DagNodeId, DagNodeErrorCode } from "./types"

export function attachStarted(
  context: SchedulerContext,
  nodeId: DagNodeId,
  result: Extract<OwnedStartResult, { readonly kind: "started" }>,
): void {
  const node = nodeById(context.journal.snapshot(), nodeId)
  const attempt = node.attempt + 1
  context.journal.append(dagNodeTaskAttachedEvent({ nodeId, taskId: result.task_id, attempt }))
  if (result.status === "pending") {
    if (!result.reused && result.queue_position !== undefined) {
      context.journal.append({
        type: "dag.node.transitioned",
        nodeId,
        from: "scheduled",
        to: "scheduled",
        reason: { kind: "task_queued", queuePosition: result.queue_position },
      })
    }
    watchQueuedPromotion(context, nodeId, result.task_id)
  } else if (result.status === "running") {
    transition(context, nodeId, "running", result.reused ? { kind: "resumed" } : { kind: "started" })
  }
  context.attachedTaskIds.set(nodeId, result.task_id)
  attachTaskSettlement(context, nodeId, result.task_id)
}

function watchQueuedPromotion(context: SchedulerContext, nodeId: DagNodeId, taskId: string): void {
  disposePromotionWatch(context, nodeId)
  const foldPromotion = (): void => {
    if (context.suspended || context.cancellationStarted) return
    if (context.taskManager.get(taskId)?.status !== "running") return
    disposePromotionWatch(context, nodeId)
    // A task can terminalize straight from the queue (cancelled/errored before launch); by the
    // time a stray event lands the node may already be folded, and a terminal node must never be
    // dragged back to running (that path is reserved for explicit revives).
    if (nodeById(context.journal.snapshot(), nodeId).state !== "scheduled") return
    transition(context, nodeId, "running", { kind: "started" })
  }
  const unsubscribe = context.taskManager.subscribeChild(taskId, foldPromotion)
  context.promotionWatches.set(nodeId, unsubscribe)
  // Level-triggered arm check: the queue can grant, launch, and flip the record to running between
  // startOwned's pending snapshot and this arm point, and a live-handle subscription never replays
  // missed events - without this a node promoted in that window sits "scheduled" until terminal.
  foldPromotion()
}

export function disposePromotionWatch(context: SchedulerContext, nodeId: DagNodeId): void {
  const dispose = context.promotionWatches.get(nodeId)
  if (dispose === undefined) return
  context.promotionWatches.delete(nodeId)
  dispose()
}

export function attachTaskSettlement(context: SchedulerContext, nodeId: DagNodeId, taskId: string): AttachedTask {
  const folded = deferredSignal()
  const waiting = new AbortController()
  const task: AttachedTask = {
    nodeId,
    taskId,
    attempt: nodeById(context.journal.snapshot(), nodeId).attempt,
    folded: folded.promise,
    resolveFolded: () => {
      waiting.abort()
      folded.resolve()
    },
  }
  context.attachedTasks.set(nodeId, task)
  const { settle } = context.settlements
  void context.taskManager.waitFor(taskId, { signal: waiting.signal }).then(
    (record) => settle(task, { nodeId, kind: "record", record }),
    (error: unknown) => settle(task, { nodeId, kind: "error", error }),
  )
  return task
}

export async function watchRevivedInScheduler(
  context: SchedulerContext,
  nodeId: DagNodeId,
  taskId: string,
): Promise<void> {
  context.attachedTaskIds.set(nodeId, taskId)
  const task = attachTaskSettlement(context, nodeId, taskId)
  await task.folded
}

export async function settleOne(context: SchedulerContext, residencyReleased?: Promise<void>): Promise<boolean> {
  if (context.infrastructureRetries.takeReady()) return true
  const entry = await context.settlements.next(residencyReleased)
  if (context.suspended || context.cancellationStarted) return false
  if (entry === null) return true
  const { task, settled } = entry
  if (context.attachedTasks.get(settled.nodeId) !== task) return true
  context.attachedTasks.delete(settled.nodeId)
  context.attachedTaskIds.delete(settled.nodeId)
  disposePromotionWatch(context, settled.nodeId)
  try {
    const { nodeId } = task
    const record = settled.kind === "record" ? settled.record : undefined
    if (record?.status === "pending" || record?.status === "running" || record?.status === "paused") {
      throw new Error(`TaskManager.waitFor returned nonterminal task ${record.task_id}`)
    }
    const failure =
      settled.kind === "error"
        ? { code: "task_error" as const, message: errorMessage(settled.error) }
        : record && record.status !== "completed"
          ? taskFailure(record.status, record.error_message)
          : undefined
    const from = nodeById(context.journal.snapshot(), nodeId).state
    const event = context.journal.append(
      dagNodeTransitionedEvent({
        nodeId,
        from,
        to: failure ? "failed" : "completed",
        reason: failure ? { kind: "failed" } : { kind: "succeeded" },
      }),
      (checkpoint) => {
        const node = nodeById(checkpoint, nodeId)
        if (TERMINAL_NODE_STATES.has(node.state) || node.taskId !== task.taskId || node.attempt !== task.attempt)
          return false
        if (record) context.pendingTerminalResults.set(nodeId, { record })
        if (failure) context.pendingErrors.set(nodeId, nodeError(nodeId, failure.code, failure.message, context.now))
        return true
      },
    )
    if (event && failure && record) context.infrastructureRetries.retry(nodeId, record)
  } finally {
    context.pendingErrors.delete(task.nodeId)
    context.pendingTerminalResults.delete(task.nodeId)
    task.resolveFolded()
  }
  return true
}

function taskFailure(
  status: Exclude<TaskStatus, "completed" | "pending" | "running" | "paused">,
  message?: string,
): {
  readonly code: DagNodeErrorCode
  readonly message: string
} {
  switch (status) {
    case "error":
      return { code: "task_error", message: message ?? "task failed" }
    case "interrupted":
      return { code: "task_interrupted", message: message ?? "task was interrupted" }
    case "lost":
      return { code: "task_lost", message: message ?? "task was lost" }
    case "cancelled":
      return { code: "task_cancelled", message: message ?? "task was cancelled" }
    default: {
      const exhaustive: never = status
      throw new Error(`unexpected task status ${String(exhaustive)}`)
    }
  }
}
