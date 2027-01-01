import { expect, spyOn, test } from "bun:test"
import { Socket } from "node:net"

import { type RpcObject, withRpcSocket } from "./socket-client"

function fakeSocket(onWrite: (frame: RpcObject, socket: Socket) => void): Socket {
  const socket = new Socket()
  spyOn(socket, "write").mockImplementation((data: string | Uint8Array) => {
    queueMicrotask(() => onWrite(JSON.parse(String(data)) as RpcObject, socket))
    return true
  })
  queueMicrotask(() => socket.emit("connect"))
  return socket
}

const frame = (fields: Record<string, unknown>) => `${JSON.stringify(fields)}\n`

test("#given one reply split over many chunks #when it is read #then it arrives whole and each character is searched once, not once per later chunk", async () => {
  // given
  const indexOf = String.prototype.indexOf
  let searched = 0
  let size = 0
  const payload = `${"x".repeat(64 * 1024)}한`
  const connect = () =>
    fakeSocket((request, socket) => {
      const bytes = Buffer.from(frame({ id: request.id, data: payload }))
      size = bytes.length
      const search = spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, needle, from = 0) {
        const at = indexOf.call(this, needle, from)
        if (needle === "\n") searched += (at < 0 ? this.length : at + needle.length) - from
        return at
      })
      try {
        // The last boundary falls after the first of the three bytes of the final character.
        const inside = bytes.indexOf("한") + 1
        for (let at = 0; at < inside; at += 1023) socket.emit("data", bytes.subarray(at, Math.min(at + 1023, inside)))
        socket.emit("data", bytes.subarray(inside))
      } finally {
        search.mockRestore()
      }
    })

  // when
  const reply = await withRpcSocket("endpoint", { timeoutMs: 10_000, connect }, (request) =>
    request({ type: "get_messages" }),
  )

  // then: below the reply's length, the reader searches by a means this count does not see
  expect(reply.data).toBe(payload)
  expect(searched).toBeGreaterThan(64 * 1024)
  expect(searched).toBeLessThanOrEqual(2 * size)
})

test("#given a listener that throws on the first of several frames in one chunk #then the later frames wait for the next chunk and arrive before its own", async () => {
  // given
  const sockets: Socket[] = []
  const connect = () => {
    const socket = fakeSocket(() => undefined)
    sockets.push(socket)
    return socket
  }
  const seen: unknown[] = []
  const listen = {
    frame: ({ n }: RpcObject) => {
      seen.push(n)
      if (n === 1) throw new Error("listener boom")
    },
    closed: () => undefined,
  }

  // when
  await withRpcSocket("endpoint", { timeoutMs: 10_000, connect, listen }, async () => {
    const [socket] = sockets
    expect(() => socket?.emit("data", Buffer.from(frame({ n: 1 }) + frame({ n: 2 }) + frame({ n: 3 })))).toThrow(
      "listener boom",
    )
    expect(seen).toEqual([1])
    socket?.emit("data", Buffer.from(frame({ n: 4 })))
  })

  // then
  expect(seen).toEqual([1, 2, 3, 4])
})
