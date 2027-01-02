import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { runLazyCodexManualUpdate } from "./lazycodex-manual-update"

describe("runLazyCodexManualUpdate", () => {
  test("#given any session folder #when an update runs #then it runs in the home folder", async () => {
    // given
    const home = tmpdir()
    const calls: { command: string; cwd: string }[] = []

    // when
    const exitCode = await runLazyCodexManualUpdate({
      env: {
        HOME: home,
        USERPROFILE: home,
        LAZYCODEX_CURRENT_VERSION: "1.0.0",
        LAZYCODEX_LATEST_VERSION: "1.0.1",
        LAZYCODEX_AUTO_UPDATE_COMMAND: "update-command",
      },
      invokedPath: "/opt/lazycodex/cli.js",
      log: () => undefined,
      runCommand: async (command, _args, options) => {
        calls.push({ command, cwd: options.cwd })
      },
    })

    // then
    expect(exitCode).toBe(0)
    expect(calls).toEqual([{ command: "update-command", cwd: home }])
  })
})
