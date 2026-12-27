import { fsErrorCode } from "../fs/retry"
import { GitBusyError } from "../git/errors"

/** A file another process holds is not a defect of the batch: its plan stays and the caller comes back. */
export async function retryableWhenHeld<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (isHeldByAnotherProcess(error))
      throw new GitBusyError(`Memory files are in use: ${error.message}`, { cause: error })
    throw error
  }
}

// Windows answers EPERM or EACCES for a file another process holds; elsewhere those are permanent.
function isHeldByAnotherProcess(error: unknown): error is Error {
  const code = fsErrorCode(error)
  if (!(error instanceof Error) || code === undefined) return false
  return code === "EBUSY" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"))
}
