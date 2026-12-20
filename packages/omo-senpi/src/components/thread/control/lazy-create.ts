import type * as Create from "./create"

/**
 * thread_create's body ships in the thread client sidecar (`#omo-thread-client-runtime`), which every thread operation
 * already loads for the live host, so `omo.js` carries none of it.
 */
export const createThread = async (...args: Parameters<typeof Create.createThread>) =>
  await (await import("#omo-thread-client-runtime")).createThread(...args)
