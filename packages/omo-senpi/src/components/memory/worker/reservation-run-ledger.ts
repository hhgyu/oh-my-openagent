import { join } from "node:path"
import {
  createNodeGitExec,
  GitMemoryRepo,
  parseReservationRunLedger,
  type MemoryIdentity,
  type ReflectionWorktree,
  type ReservationRunLedger,
  type ReservedRun,
} from "@oh-my-opencode/memory-core"

import { readRunJson } from "./run-artifacts"

export { parseReservationRunLedger, type ReservationRunLedger }

export function reservationGeneration(run: ReservedRun): string {
  return JSON.stringify([
    run.runId,
    run.reservedAt,
    run.launcherPid,
    run.launcherHostname,
    run.launcherMachineId,
    run.launcherProcessStart,
  ])
}

export function sameRunGeneration(ledger: ReservationRunLedger, expected: ReservationRunLedger): boolean {
  return (
    ledger.runId === expected.runId &&
    ledger.reservationGeneration === expected.reservationGeneration &&
    ledger.startedAt === expected.startedAt &&
    ledger.worktreeDir === expected.worktreeDir &&
    ledger.worktreeBranch === expected.worktreeBranch
  )
}

export async function readFinalizationLedger(
  runDir: string,
  expected: ReservationRunLedger,
): Promise<ReservationRunLedger> {
  const ledger = parseReservationRunLedger(await readRunJson<unknown>(join(runDir, "ledger.json")))
  if (!sameRunGeneration(ledger, expected)) throw new Error(`Finalization ledger mismatch: ${expected.runId}`)
  return ledger
}

export function worktreeFromLedger(identity: MemoryIdentity, ledger: ReservationRunLedger): ReflectionWorktree {
  return {
    parent: new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id }),
    dir: ledger.worktreeDir,
    branch: ledger.worktreeBranch,
    baseSha: ledger.baseSha,
    gitFilePath: ledger.gitFilePath,
    gitFileSnapshot: ledger.gitFileSnapshot,
    commonConfigPath: ledger.commonConfigPath,
    commonConfigSnapshot: ledger.commonConfigSnapshot,
    exec: createNodeGitExec(),
  }
}
