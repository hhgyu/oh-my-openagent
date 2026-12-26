import { expect, test } from "bun:test"
import { join } from "node:path"

// The adopted generation is process-wide state, so a child process records it.
const probe = `import { recordAdoptedEngineTrust } from ${JSON.stringify(Bun.resolveSync("@code-yeongyu/senpi/engine-trust", import.meta.dir))}
import { withAdoptedEngineTrust } from ${JSON.stringify(join(import.meta.dir, "child-engine-trust-env.ts"))}
const file = process.platform === "win32" ? "C:\\\\trust\\\\generation.pem" : "/trust/generation.pem"
recordAdoptedEngineTrust({ v: 1, file, sha256: "a".repeat(64), user: null, automatic: "os", fallbackReason: null, defaults: { file, dir: file }, owner: "server", restore: {} })
const env = { NODE_USE_SYSTEM_CA: "1", BUN_OPTIONS: "--smol" }
const read = (command) => {
  const next = withAdoptedEngineTrust(env, command)
  return { marker: "SENPI_ENGINE_TRUST" in next, systemCa: next.NODE_USE_SYSTEM_CA ?? null, bunOptions: next.BUN_OPTIONS ?? null }
}
process.stdout.write(JSON.stringify({ own: read(process.execPath), other: read(process.execPath + "-other") }))`

test("#given an adopted trust generation #when a memory child starts #then only this executable receives it and another engine keeps its TLS environment", async () => {
  // given / when
  const child = Bun.spawn([process.execPath, "-e", probe], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])

  // then
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(stdout)).toEqual({
    own: { marker: true, systemCa: null, bunOptions: null },
    other: { marker: false, systemCa: "1", bunOptions: "--smol" },
  })
})
