import { afterEach, expect, spyOn, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { materializeProvisionedExecutable } from "../compile-runtime"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

test("concurrent provisioners sharing a PID cannot consume each other's temporary executable", () => {
  // given: workers (or separate PID namespaces) can share a PID and destination.
  const root = fs.mkdtempSync(join(tmpdir(), "omo-provision-race-"))
  roots.push(root)
  const source = join(root, "source")
  const destination = join(root, "omo")
  fs.writeFileSync(source, "complete executable\n")
  const copyFile = fs.copyFileSync
  let competing = false
  const copy = spyOn(fs, "copyFileSync").mockImplementation((from, to, flags) => {
    copyFile(from, to, flags)
    if (!competing) {
      competing = true
      materializeProvisionedExecutable(source, destination, "linux")
    }
  })

  // when: the second provisioner publishes after the first copies, before chmod.
  try {
    expect(() => materializeProvisionedExecutable(source, destination, "linux")).not.toThrow()
  } finally {
    copy.mockRestore()
  }

  // then: both complete, and the published executable is ready to execute.
  expect(competing).toBe(true)
  expect(fs.readFileSync(destination, "utf8")).toBe("complete executable\n")
  if (process.platform !== "win32") expect(fs.statSync(destination).mode & 0o777).toBe(0o755)
  expect(fs.readdirSync(root).sort()).toEqual(["omo", "source"])
})

function provisionRoot(source: string) {
  const root = fs.mkdtempSync(join(tmpdir(), "omo-provision-"))
  roots.push(root)
  fs.writeFileSync(join(root, "source"), source)
  return { root, source: join(root, "source"), destination: join(root, "omo.exe") }
}

test("#given a Windows copy that dies midway #when the next start provisions #then no partial executable ever has the final name", () => {
  // given
  const { root, source, destination } = provisionRoot("complete executable\n")
  const copy = spyOn(fs, "copyFileSync").mockImplementation((_from, to) => {
    fs.writeFileSync(to, "compl")
    throw new Error("killed")
  })

  // when
  try {
    expect(() => materializeProvisionedExecutable(source, destination, "win32")).toThrow("killed")
  } finally {
    copy.mockRestore()
  }

  // then
  expect(fs.readdirSync(root)).toEqual(["source"])
  materializeProvisionedExecutable(source, destination, "win32")
  expect(fs.readFileSync(destination, "utf8")).toBe("complete executable\n")
})

test("#given a partial Windows executable under the final name #when a start provisions #then it is replaced", () => {
  // given
  const { source, destination } = provisionRoot("complete executable\n")
  fs.writeFileSync(destination, "compl")

  // when
  materializeProvisionedExecutable(source, destination, "win32")

  // then
  expect(fs.readFileSync(destination, "utf8")).toBe("complete executable\n")
})

test.skipIf(process.platform !== "win32")(
  "#given a running Windows executable of another build under the final name #when a start provisions #then the new one takes the name and the old one keeps running",
  async () => {
    // given
    const { source, destination } = provisionRoot("another build\n")
    fs.copyFileSync(process.execPath, destination)
    const child = spawn(destination, ["-e", 'process.stdin.resume(); console.log("ready")'], {
      windowsHide: true,
      timeout: 15_000,
    })
    const closed = once(child, "close")
    try {
      await once(child.stdout, "data")

      // when
      materializeProvisionedExecutable(source, destination, "win32")

      // then
      expect(fs.readFileSync(destination, "utf8")).toBe("another build\n")
      expect(child.exitCode).toBeNull()
    } finally {
      child.kill()
      await closed
    }
  },
)
