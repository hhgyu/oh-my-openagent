import type { SteeringPort } from "./types"

/** Marks the run a message was accepted into, which keeps a refusal of that run's first message from taking it back. */
export function recordAcceptedSend(port: SteeringPort, taskId: string, runEpoch: number): void {
  port.store.mutate(taskId, (record) =>
    record.notification.run_epoch === runEpoch ? { ...record, accepted_send_epoch: runEpoch } : record,
  )
}

export type RunDeliveries = ReturnType<typeof createRunDeliveries>

/**
 * Counts the messages on their way into a run. A refused revival of that run is settled by whichever delivery ends
 * last, so its slot is not handed on while a child may still accept one of them.
 */
export function createRunDeliveries() {
  const runs = new Map<string, { open: number; settle?: () => Promise<unknown> }>()
  const key = (taskId: string, runEpoch: number): string => `${taskId}:${runEpoch}`
  return {
    begin(taskId: string, runEpoch: number): () => Promise<void> {
      const id = key(taskId, runEpoch)
      const run = runs.get(id) ?? { open: 0 }
      run.open += 1
      runs.set(id, run)
      return async () => {
        run.open -= 1
        if (run.open > 0) return
        runs.delete(id)
        await run.settle?.()
      }
    },
    async settleWhenLast<T>(taskId: string, runEpoch: number, settle: () => Promise<T>): Promise<T | undefined> {
      const run = runs.get(key(taskId, runEpoch))
      if (run === undefined) return settle()
      run.settle = settle
      return undefined
    },
  }
}
