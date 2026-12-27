import { createHash, randomUUID } from "node:crypto"
import { basename, dirname, join } from "node:path"

import { getPidLiveness, getProcessStartIdentity } from "../locks/process-identity"

// The private names path-state-files swaps a note through. Each carries its writer's pid and a stamp
// of that process's start identity, so a pid that was reused does not keep a dead writer's files.

export type SwapKind = "reserved-" | "moved-" | "temporary"

export interface SwapName {
  readonly name: string
  readonly kind: SwapKind
  readonly pid: number
  readonly stamp: string | undefined
}

const SWAP_NAME =
  /^\.(.+)\.omo-(moved-|reserved-)?(\d+)(?:\.([0-9a-f]{16}))?-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const SCHEME_LENGTH = 4

export async function swapPath(target: string, kind: SwapKind): Promise<string> {
  const identity = await getProcessStartIdentity(process.pid)
  const owner = identity === null ? String(process.pid) : `${process.pid}.${startStamp(identity)}`
  const prefix = kind === "temporary" ? "" : kind
  return join(dirname(target), `.${basename(target)}.omo-${prefix}${owner}-${randomUUID()}`)
}

export function parseSwapName(segment: string): SwapName | undefined {
  const match = SWAP_NAME.exec(segment)
  if (match === null) return undefined
  const [, name = "", kind, pid, stamp] = match
  return {
    name,
    kind: kind === "moved-" || kind === "reserved-" ? kind : "temporary",
    pid: Number(pid),
    stamp,
  }
}

/** Proof only: an unknown liveness, a name without a stamp or an incomparable identity keeps the owner. */
export async function isSwapOwnerGone({ pid, stamp }: SwapName): Promise<boolean> {
  const liveness = getPidLiveness(pid)
  if (liveness !== "alive" || stamp === undefined) return liveness === "dead"
  const identity = await getProcessStartIdentity(pid)
  if (identity === null) return false
  const actual = startStamp(identity)
  return actual.slice(0, SCHEME_LENGTH) === stamp.slice(0, SCHEME_LENGTH) && actual !== stamp
}

function startStamp(identity: string): string {
  const hex = (value: string) => createHash("sha256").update(value).digest("hex")
  const scheme = identity.slice(0, identity.indexOf(":"))
  return `${hex(scheme).slice(0, SCHEME_LENGTH)}${hex(identity).slice(0, 16 - SCHEME_LENGTH)}`
}
