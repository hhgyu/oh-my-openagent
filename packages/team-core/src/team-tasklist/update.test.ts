/// <reference types="bun-types" />

import { expect, spyOn, test } from "bun:test"

import { getTaskClaimLockPath, getTaskFilePath, resolveBaseDir } from "../team-registry"
import * as locks from "../team-state-store/locks"
import { TaskSchema } from "../types"

import { claimTask } from "./claim"
import { getTask } from "./get"
import { createTask } from "./store"
import { createTaskInput, createTasklistFixture } from "./test-support"
import { CrossOwnerUpdateError, InvalidTaskTransitionError, updateTaskStatus } from "./update"

/** Resolves when the next task operation asks for its lock. The caller restores the spy. */
function nextLockRequest() {
  const requested = Promise.withResolvers<void>()
  const withLock = locks.withLock
  const spy = spyOn(locks, "withLock").mockImplementation((...args) => {
    requested.resolve()
    return withLock(...args)
  })
  return { promise: requested.promise, restore: () => spy.mockRestore() }
}

test("updateTaskStatus supports the one-way claim to complete flow", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(fixture.teamRunId, createTaskInput(), fixture.config)
    await claimTask(fixture.teamRunId, task.id, "member-a", fixture.config)

    // when
    await updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "member-a", fixture.config)
    const completedTask = await updateTaskStatus(fixture.teamRunId, task.id, "completed", "member-a", fixture.config)
    const loadedTask = await getTask(fixture.teamRunId, task.id, fixture.config)

    // then
    expect(completedTask.status).toBe("completed")
    expect(loadedTask.status).toBe("completed")
  } finally {
    await fixture.cleanup()
  }
}, 30_000)

test("updateTaskStatus auto-claims when a member starts a pending task directly", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(fixture.teamRunId, createTaskInput(), fixture.config)

    // when
    const inProgressTask = await updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "member-a", fixture.config)
    const loadedTask = await getTask(fixture.teamRunId, task.id, fixture.config)

    // then
    expect(inProgressTask.status).toBe("in_progress")
    expect(inProgressTask.owner).toBe("member-a")
    expect(typeof inProgressTask.claimedAt).toBe("number")
    expect(loadedTask.status).toBe("in_progress")
    expect(loadedTask.owner).toBe("member-a")
    expect(typeof loadedTask.claimedAt).toBe("number")
  } finally {
    await fixture.cleanup()
  }
}, 30_000)

test("updateTaskStatus rejects a stale write after concurrent deletion wins", async () => {
  const fixture = await createTasklistFixture()
  const deletionWriteStarted = Promise.withResolvers<void>()
  const staleWriteStarted = Promise.withResolvers<void>()
  const releaseDeletionWrite = Promise.withResolvers<void>()
  const releaseStaleWrite = Promise.withResolvers<void>()
  const atomicWrite = locks.atomicWrite

  try {
    const task = await createTask(
      fixture.teamRunId,
      createTaskInput({ status: "claimed", owner: "member-a", claimedAt: Date.now() }),
      fixture.config,
    )
    const baseDirectory = resolveBaseDir(fixture.config)
    const taskPath = getTaskFilePath(baseDirectory, fixture.teamRunId, task.id)
    const lockPath = getTaskClaimLockPath(baseDirectory, fixture.teamRunId, task.id)
    const atomicWriteSpy = spyOn(locks, "atomicWrite").mockImplementation(async (filePath, content, deps) => {
      const writtenTask = TaskSchema.parse(JSON.parse(content.toString()))
      if (writtenTask.status === "deleted") {
        deletionWriteStarted.resolve()
        await releaseDeletionWrite.promise
      }
      if (writtenTask.status === "in_progress") {
        staleWriteStarted.resolve()
        await releaseStaleWrite.promise
      }
      await atomicWrite(filePath, content, deps)
    })

    let staleReachedLock: ReturnType<typeof nextLockRequest> | undefined
    try {
      const deletion = updateTaskStatus(fixture.teamRunId, task.id, "deleted", "lead-member", fixture.config)
      await deletionWriteStarted.promise
      staleReachedLock = nextLockRequest()
      const staleTransition = updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "member-a", fixture.config)
      const staleResult = staleTransition.then(
        (updatedTask) => ({ kind: "fulfilled", updatedTask }) as const,
        (error: unknown) => ({ error, kind: "rejected" }) as const,
      )
      // The stale update has read the task once it either asks for the lock or, unserialized, starts its write.
      await Promise.race([staleReachedLock.promise, staleWriteStarted.promise])
      expect(await Bun.file(lockPath).exists()).toBe(true)
      releaseDeletionWrite.resolve()
      await deletion
      releaseStaleWrite.resolve()
      const result = await staleResult
      const persistedTask = TaskSchema.parse(await Bun.file(taskPath).json())
      expect(persistedTask.status).toBe("deleted")
      expect(result.kind).toBe("rejected")
      if (result.kind === "rejected") {
        expect(result.error).toBeInstanceOf(InvalidTaskTransitionError)
        expect(result.error).toHaveProperty("message", "no reverse transitions from deleted to in_progress")
      }
    } finally {
      releaseDeletionWrite.resolve()
      releaseStaleWrite.resolve()
      atomicWriteSpy.mockRestore()
      staleReachedLock?.restore()
    }
  } finally {
    await fixture.cleanup()
  }
})

test("a pending task can be claimed after a non-claiming lock holder releases it", async () => {
  // given
  const fixture = await createTasklistFixture()
  try {
    const task = await createTask(fixture.teamRunId, createTaskInput(), fixture.config)
    const path = getTaskClaimLockPath(resolveBaseDir(fixture.config), fixture.teamRunId, task.id)
    const waiting = Promise.withResolvers<void>()
    const withLock = locks.withLock
    let claim: Promise<typeof task> | undefined

    // when
    await withLock(path, async () => {
      const spy = spyOn(locks, "withLock").mockImplementation((...args) => {
        waiting.resolve()
        return withLock(...args)
      })
      try {
        claim = claimTask(fixture.teamRunId, task.id, "member-a", fixture.config)
        await Promise.race([waiting.promise, claim])
      } finally {
        spy.mockRestore()
      }
    })

    // then
    expect((await claim)?.owner).toBe("member-a")
  } finally {
    await fixture.cleanup()
  }
})

test("a multiline deletion owner leaves no claim lock", async () => {
  // given
  const fixture = await createTasklistFixture()
  try {
    const task = await createTask(fixture.teamRunId, createTaskInput(), fixture.config)
    const path = getTaskClaimLockPath(resolveBaseDir(fixture.config), fixture.teamRunId, task.id)

    // when
    await updateTaskStatus(fixture.teamRunId, task.id, "deleted", "lead\r\nmember", fixture.config)

    // then
    expect(await Bun.file(path).exists()).toBe(false)
    expect((await updateTaskStatus(fixture.teamRunId, task.id, "deleted", "lead", fixture.config)).status).toBe(
      "deleted",
    )
  } finally {
    await fixture.cleanup()
  }
})

test("updateTaskStatus rejects reverse transitions", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(
      fixture.teamRunId,
      createTaskInput({ status: "completed", owner: "member-a", claimedAt: Date.now() }),
      fixture.config,
    )

    // when
    const reversedTransition = updateTaskStatus(fixture.teamRunId, task.id, "claimed", "member-a", fixture.config)

    // then
    await expect(reversedTransition).rejects.toBeInstanceOf(InvalidTaskTransitionError)
    await expect(reversedTransition).rejects.toHaveProperty(
      "message",
      "no reverse transitions from completed to claimed",
    )
  } finally {
    await fixture.cleanup()
  }
})

test("updateTaskStatus rejects non-owner updates except deletion", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(
      fixture.teamRunId,
      createTaskInput({ status: "claimed", owner: "member-a", claimedAt: Date.now() }),
      fixture.config,
    )

    // when
    const crossOwnerUpdate = updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "member-b", fixture.config)

    // then
    await expect(crossOwnerUpdate).rejects.toBeInstanceOf(CrossOwnerUpdateError)

    // when
    const deletedTask = await updateTaskStatus(fixture.teamRunId, task.id, "deleted", "lead-member", fixture.config)

    // then
    expect(deletedTask.status).toBe("deleted")
  } finally {
    await fixture.cleanup()
  }
})

test("#given traversal task id #when updating a task #then it rejects before writing outside the task directory", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    // when
    const updatedTask = updateTaskStatus(fixture.teamRunId, "../escape", "completed", "member-a", fixture.config)

    // then
    await expect(updatedTask).rejects.toThrow("team path escapes base directory")
  } finally {
    await fixture.cleanup()
  }
})

test("a member gets no success for a status another member reached while it waited", async () => {
  // given
  const fixture = await createTasklistFixture()
  try {
    const task = await createTask(
      fixture.teamRunId,
      createTaskInput({ status: "claimed", owner: "member-a", claimedAt: Date.now() }),
      fixture.config,
    )
    const baseDirectory = resolveBaseDir(fixture.config)
    const taskPath = getTaskFilePath(baseDirectory, fixture.teamRunId, task.id)
    let update: Promise<unknown> | undefined

    // when
    await locks.withLock(getTaskClaimLockPath(baseDirectory, fixture.teamRunId, task.id), async () => {
      const waiting = nextLockRequest()
      try {
        update = updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "member-b", fixture.config)
        update.catch(() => undefined)
        await waiting.promise
      } finally {
        waiting.restore()
      }
      await locks.atomicWrite(taskPath, JSON.stringify({ ...task, status: "in_progress" }))
    })

    // then
    await expect(update).rejects.toBeInstanceOf(CrossOwnerUpdateError)
  } finally {
    await fixture.cleanup()
  }
})

test("updateTaskStatus reports the deletion when a pending task is deleted before its claim", async () => {
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(fixture.teamRunId, createTaskInput(), fixture.config)
    const withLock = locks.withLock
    let deleted = false
    const spy = spyOn(locks, "withLock").mockImplementation(async (...args) => {
      if (!deleted) {
        deleted = true
        await updateTaskStatus(fixture.teamRunId, task.id, "deleted", "lead-member", fixture.config)
      }
      return withLock(...args)
    })

    try {
      const started = updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "member-a", fixture.config)
      await expect(started).rejects.toBeInstanceOf(InvalidTaskTransitionError)
    } finally {
      spy.mockRestore()
    }
  } finally {
    await fixture.cleanup()
  }
}, 30_000)
