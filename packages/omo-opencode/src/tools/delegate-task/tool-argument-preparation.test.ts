/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { prepareDelegateTaskArgs } from "./tool-argument-preparation"
import type { ToolContextWithMetadata } from "./types"

const context: ToolContextWithMetadata = {
  sessionID: "ses_parent",
  messageID: "msg_parent",
  agent: "sisyphus",
  abort: new AbortController().signal,
}

describe("prepareDelegateTaskArgs task_id", () => {
  test("#given an invented slug #when arguments are prepared #then the call is a new delegation", async () => {
    // given
    const args = { subagent_type: "explore", prompt: "look", task_id: "explore_segment_uri" }

    // when
    const prepared = await prepareDelegateTaskArgs(args, context)

    // then
    expect(prepared.task_id).toBeUndefined()
  })

  test("#given a session id #when arguments are prepared #then it still continues that session", async () => {
    // given
    const args = { prompt: "go on", task_id: "ses_abc123" }

    // when
    const prepared = await prepareDelegateTaskArgs(args, context)

    // then
    expect(prepared.task_id).toBe("ses_abc123")
  })
})
