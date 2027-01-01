import { afterEach, expect, spyOn, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import * as net from "node:net"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"

import { connectCarrierHost } from "./carrier-connection"

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function startNoisyHost(): Promise<{ readonly endpoint: string; readonly dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "carrier-connection-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const endpoint = join(dir, "host.sock")
  const secret = randomBytes(32)
  let address = endpoint
  if (process.platform === "win32") {
    await writeFile(`${endpoint}.secret`, secret)
    const canonical = win32.normalize(endpoint).toLowerCase()
    const name = createHash("sha256")
      .update(Buffer.concat([Buffer.from(canonical, "utf8"), secret]))
      .digest("hex")
      .slice(0, 32)
    address = `\\\\.\\pipe\\senpi-rpc-${name}`
  }
  const server = net.createServer((socket) => {
    let received = Buffer.alloc(0)
    let pastSecret = process.platform !== "win32"
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk])
      if (!pastSecret) {
        if (received.length < secret.length) return
        received = received.subarray(secret.length)
        pastSecret = true
      }
      for (let end = received.indexOf("\n"); end >= 0; end = received.indexOf("\n")) {
        const request = JSON.parse(received.subarray(0, end).toString()) as { id: string; type: string }
        received = received.subarray(end + 1)
        const reply = { type: "response", id: request.id, command: request.type, success: true, data: {} }
        socket.write(`stray host output\n${JSON.stringify(reply)}\n`)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(address, resolve))
  cleanups.push(() => new Promise((resolve) => server.close(resolve)))
  return { endpoint, dir }
}

test("#given a host that writes a line that is not JSON #when a request is in flight #then the line is skipped and the reply arrives", async () => {
  // given
  const { endpoint, dir } = await startNoisyHost()
  const connection = await connectCarrierHost({ socket: endpoint, keyRoot: () => dir })
  cleanups.push(async () => connection.close())

  // when
  const reply = await connection.request({ type: "list_sessions" })

  // then
  expect(reply.success).toBe(true)
})

test("#given an event listener that throws #when one chunk carries several lines #then the lines after it are delivered with the next chunk", async () => {
  // given
  const { endpoint, dir } = await startNoisyHost()
  const opened = spyOn(net, "createConnection")
  cleanups.push(async () => opened.mockRestore())
  const connection = await connectCarrierHost({ socket: endpoint, keyRoot: () => dir })
  cleanups.push(async () => connection.close())
  const socket: unknown = opened.mock.results.at(-1)?.value
  if (!(socket instanceof net.Socket)) throw new Error("the connection opened no socket")
  const seen: unknown[] = []
  connection.onEvent((event) => {
    seen.push(event.type)
    if (event.type === "first") throw new Error("listener failed")
  })

  // when
  expect(() => socket.emit("data", Buffer.from('{"type":"first"}\n{"type":"second"}\n'))).toThrow("listener failed")
  socket.emit("data", Buffer.from('{"type":"third"}\n'))

  // then
  expect(seen).toEqual(["first", "second", "third"])
})
