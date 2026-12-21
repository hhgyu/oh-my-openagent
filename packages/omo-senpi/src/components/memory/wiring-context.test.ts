import { describe, expect, it } from "bun:test"
import { branchEntryCount } from "./wiring-context"

describe("branchEntryCount", () => {
  it("#given a session manager #when the count is read #then it is getEntryCount and no entry is materialized", () => {
    const eventCtx = {
      sessionManager: {
        getEntryCount: () => 7,
        getEntries: async () => {
          throw new Error("getEntries must not be called when getEntryCount exists")
        },
      },
    }

    expect(branchEntryCount(eventCtx)).toBe(7)
  })

  it("#given no session manager #when the count is read #then it is zero", () => {
    expect(branchEntryCount({})).toBe(0)
    expect(branchEntryCount(undefined)).toBe(0)
  })
})
