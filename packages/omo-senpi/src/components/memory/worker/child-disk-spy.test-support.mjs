// Runs under node, as the child does: records every disk call that names HOST, then answers it without any network.
import fs from "node:fs"
import module from "node:module"

const [guard, memoryDir, agentDir, host, callsJson] = process.argv.slice(2)
const seen = []

function record(owner, label) {
  for (const name of Object.keys(owner)) {
    const real = owner[name]
    if (typeof real !== "function" || /^[A-Z]/.test(name)) continue
    owner[name] = Object.assign((...args) => {
      if (typeof args[0] !== "string" || !/^[\\/]{2}/.test(args[0]) || !args[0].includes(host))
        return real.apply(owner, args)
      seen.push(`${label}.${name} ${args[0]}`)
      const error = Object.assign(new Error("no such host"), { code: "ENOENT" })
      if (label === "promises") return Promise.reject(error)
      if (name === "existsSync") return false
      if (typeof args.at(-1) === "function") return args.at(-1)(error)
      throw error
    }, real)
  }
}
record(fs, "fs")
record(fs.promises, "promises")
module.syncBuiltinESMExports()

const { openChildSession } = await import("./child-session.test-support.ts")
const calls = JSON.parse(callsJson)
const session = await openChildSession({
  cwd: memoryDir,
  agentDir,
  guard,
  tools: [...new Set(calls.map(([tool]) => tool))],
})
const results = []
for (const [tool, params] of calls) {
  seen.length = 0
  results.push({
    call: `${tool} ${JSON.stringify(params)}`,
    answer: await session.answer(tool, params),
    disk: [...seen],
  })
}
await session.close()
process.stdout.write(`\n${JSON.stringify(results)}\n`, () => process.exit(0))
