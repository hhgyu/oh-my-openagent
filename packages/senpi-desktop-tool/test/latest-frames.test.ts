import { describe, expect, it } from "vitest"
import { LatestFrames } from "../src/latest-frames"

describe("LatestFrames", () => {
  it("names each target's own last screenshot", () => {
    const frames = new LatestFrames()
    frames.capture("101")("101-1")
    frames.capture("desktop")("desktop-1")
    expect([frames.input("101")(), frames.input("desktop")(), frames.input("202")()]).toEqual([
      "101-1",
      "desktop-1",
      undefined,
    ])
  })

  it("names no screenshot for input sent while one was still being taken", () => {
    const frames = new LatestFrames()
    frames.capture("101")("101-1")
    const captured = frames.capture("101")
    const named = frames.input("101")
    captured("101-2")
    expect([named(), frames.input("101")()]).toEqual([undefined, "101-2"])
  })

  it("names no screenshot for input that a later one may have overtaken", () => {
    const frames = new LatestFrames()
    frames.capture("101")("101-1")
    const named = frames.input("101")
    frames.capture("101")("101-2")
    expect(named()).toBeUndefined()
  })

  it("names none of two overlapping screenshots of one target, then the next one", () => {
    const frames = new LatestFrames()
    const first = frames.capture("101")
    const second = frames.capture("101")
    first("101-1")
    second("101-2")
    const overlapped = frames.input("101")()
    frames.capture("101")("101-3")
    expect([overlapped, frames.input("101")()]).toEqual([undefined, "101-3"])
  })

  it("forgets the screenshot before one that failed, because the engine may have taken it", () => {
    const frames = new LatestFrames()
    frames.capture("101")("101-1")
    frames.capture("101")()
    const failed = frames.input("101")()
    frames.capture("101")("101-3")
    expect([failed, frames.input("101")()]).toEqual([undefined, "101-3"])
  })

  it.each([
    ["Desktop", "desktop"],
    ["display: ACTIVE ", "display:active"],
    ["display:", "display:active"],
    ["display: 2", "display:2"],
  ])("reads %j and %j as one target, as the engine does", (captured, clicked) => {
    const frames = new LatestFrames()
    frames.capture(captured)("f-1")
    expect(frames.input(clicked)()).toBe("f-1")
  })
})
