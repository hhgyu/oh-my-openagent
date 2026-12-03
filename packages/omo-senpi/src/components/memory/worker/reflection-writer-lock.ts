import { createLockRecord, memoryWriterLockPath, withLock } from "@oh-my-opencode/memory-core"
import type { RunFinalizationContext } from "./run-finalization-types"

export async function withReflectionWriterLock<T>(
  context: Pick<RunFinalizationContext, "identity" | "withWriterLock">,
  operation: () => Promise<T>,
): Promise<T> {
  if (context.withWriterLock !== undefined) return await context.withWriterLock(operation)
  const record = await createLockRecord("memory-write")
  return await withLock(memoryWriterLockPath(context.identity.paths.locks), record, operation, {
    waitTimeoutMs: 5_000,
  })
}
