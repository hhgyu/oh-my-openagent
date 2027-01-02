import { describe, expect, test } from "bun:test"

import { resolve } from "node:path"

import { resolveOmoComputerSettings } from "./settings"

describe("computer settings bridge", () => {
  test("#given the four reserved v2 keys in omo.json #when resolved #then each reaches the tool settings", () => {
    // given: the snake_case omo.json spelling of the keys reserved for computer use v2.
    const block = { run_sandbox: "quickjs", intervention: "continue", macos_key_priming: "on", trace: true } as const

    // when
    const { runSandbox, intervention, macosKeyPriming, trace } = resolveOmoComputerSettings(block, "darwin")

    // then
    expect({ runSandbox, intervention, macosKeyPriming, trace }).toEqual({
      runSandbox: "quickjs",
      intervention: "continue",
      macosKeyPriming: "on",
      trace: true,
    })
  })

  test("#given no computer block #when resolved #then intervention continues and the other reserved keys keep today's behavior", () => {
    // when
    const { runSandbox, intervention, macosKeyPriming, trace } = resolveOmoComputerSettings(undefined, "darwin")

    // then
    expect({ runSandbox, intervention, macosKeyPriming, trace }).toEqual({
      runSandbox: "vm",
      intervention: "continue",
      macosKeyPriming: "off",
      trace: false,
    })
  })

  test("#given a relative engine_path #when resolved #then it is looked up in the home directory", () => {
    const previous = process.env["HOME"]
    process.env["HOME"] = "/home/own"
    try {
      expect(resolveOmoComputerSettings({ engine_path: "tools/engine" }, "darwin").enginePath).toBe(
        resolve("/home/own/tools/engine"),
      )
    } finally {
      if (previous === undefined) delete process.env["HOME"]
      else process.env["HOME"] = previous
    }
  })
})
