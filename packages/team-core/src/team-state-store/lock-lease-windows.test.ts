import { expect, test } from "bun:test"
import { readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { createTempDirectory } from "./lock-test-support"
import { withLock } from "./locks"

const HOLD_WITHOUT_DELETE_SHARING = [
  "$ErrorActionPreference='Stop'",
  "$file=[IO.File]::Open($env:OMO_LOCK_FIXTURE,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite)",
  "try { [Console]::WriteLine('open'); [Console]::Out.Flush(); $null=[Console]::ReadLine() } finally { $file.Dispose() }",
].join("; ")

test.skipIf(process.platform !== "win32")(
  "#given the handed-over lock is read without delete sharing #when the reader closes #then restore finishes without losing the record",
  async () => {
    // given
    const root = await createTempDirectory("lock-lease-sharing-")
    const lock = join(root, "lock")
    const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "inherit",
    })
    try {
      await withLock(lock, async (lease) => {
        const original = await readFile(lock, "utf8")
        await lease.handOver(child.pid)
        const handed = await readFile(lock, "utf8")
        const reader = Bun.spawn(
          ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", HOLD_WITHOUT_DELETE_SHARING],
          {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "inherit",
            env: { ...process.env, OMO_LOCK_FIXTURE: lock },
          },
        )
        const stdout = reader.stdout.getReader()
        let restore: Promise<void> | undefined
        try {
          const line = await Promise.race([
            stdout.read(),
            sleep(5_000, undefined, { ref: false }).then(() => {
              throw new Error("Sharing handle did not open")
            }),
          ])
          expect(new TextDecoder().decode(line.value).trim()).toBe("open")

          // when
          restore = lease.restore()
          const early = await Promise.race([
            restore.then(
              () => "restored",
              () => "rejected",
            ),
            sleep(50, "pending"),
          ])

          // then
          expect(early).toBe("pending")
          expect(await readFile(lock, "utf8")).toBe(handed)
        } finally {
          try {
            reader.stdin.end()
            await reader.exited
          } finally {
            stdout.releaseLock()
            if (restore) await Promise.allSettled([restore])
          }
        }
        await restore
        expect(reader.exitCode).toBe(0)
        expect(await readFile(lock, "utf8")).toBe(original)
      })
    } finally {
      child.stdin.end()
      await child.exited
      await rm(root, { recursive: true, force: true })
    }
  },
)
