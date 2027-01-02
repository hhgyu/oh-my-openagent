import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { downloadArchive } from "./binary-downloader"

test("#given a pinned checksum #when the server sends other bytes #then nothing is written", async () => {
  const root = mkdtempSync(join(tmpdir(), "omo-download-archive-"))
  const server = Bun.serve({ port: 0, fetch: () => new Response("archive") })
  try {
    const url = `http://127.0.0.1:${server.port}/tool.tar.gz`
    const sha256 = new Bun.CryptoHasher("sha256").update("archive").digest("hex")
    const good = join(root, "good.tar.gz")
    const other = join(root, "other.tar.gz")

    await downloadArchive(url, good, sha256)
    expect(await Bun.file(good).text()).toBe("archive")
    await expect(downloadArchive(url, other, "0".repeat(64))).rejects.toThrow("checksum mismatch for other.tar.gz")
    expect(existsSync(other)).toBe(false)
  } finally {
    server.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
})
