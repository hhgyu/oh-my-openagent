# memory worker

Detached `senpi -p` reflection/dream/facts child execution and the durable run lifecycle for the memory component: supervision, finalization claims, crash reconciliation, model resolution, health, and completion delivery. Children never touch git; the parent applies writes. Score ~28 (103 files, own barrel, high export/reference density).

## Anatomy

| Path | Purpose |
|------|---------|
| `index.ts` | Barrel: completion, health, health-alert, remediation, resolve-model, runner, run-reconciliation, spawn. |
| `memory-run-supervisor.ts` | Child lifecycle: launch manifest + gated bootstrap handshake, durable run ledger, absolute hard deadline (SIGTERM->SIGKILL process group; win32 spawns non-detached with null process identity, `taskkill /T /F` tree kill, abrupt-death reconciliation resolves through the non-destructive UNKNOWN path to `abandoned.json`), `outcome.json`/`final.json` sentinels. `*.ic8.test.ts` + `memory-run-supervisor-ic8-*.ts` pin process-group/resource behavior. |
| `runner*.ts` | Reflection run execution: preflight, spawn, supervision, publication, settlement. `ReflectionRunner` / `SenpiSubprocessRunnerOptions` / `ExecutionResult` ports are injectable for tests. |
| `spawn.ts` / `spawn-supervisor.ts` / `spawn-payload.ts` / `reflection-spawn-input.ts` | Reflection/dream spawn contracts, payload materialization, supervision, and cleanup. `spawn.ts` is a thin re-export surface consumed by memory wiring and tests. Facts and the kibitzer judge run in-process via senpi-task's InProcessRunner. |
| `create-run-worktree.ts` | Isolated git worktree per reflection run. |
| `run-artifacts.ts` | Atomic JSON/text/ledger writes: temp+rename, mode 0600, with temporary cleanup on failed publication. `writeRunJsonAtomic` / `readRunJson` / `updateRunLedger` are the most-imported symbols here. |
| `run-finalization*.ts` | Terminal-state machine: claim (`-claim.ts`), gate/settlement (`-settlement.ts`), git decision (`-git.ts`), types. Matching published outcomes win races; abandoned runs are never published; inactive runs must not complete. `cleanupAndRecord` runs after the decision is durable: a worktree or branch it cannot remove records `cleanupIncomplete: true` on the ledger instead of throwing, so a landed reflection still settles. |
| `run-reconciliation.ts` | Startup scan: run directories, process liveness, sentinel waiting, state repair. Retired directories with ledger/terminal timestamps older than the active reservation do not hide a confirmed-dead launcher; historical artifacts stay intact while pending work promotes. Terminal timestamps come from `final.json.finishedAt` or `abandoned.json.abandonedAt`. A run that already has `final.json` or `abandoned.json` is never quarantined: under a dead launcher its reservation is released as `failed` and the dir is untouched (its timestamps cannot attribute that terminal artifact to this reservation, so its outcome is not trusted). Unfinished runs are quarantined (`run-reconciliation-prelaunch.ts`: `quarantined.json` + `reservation.quarantined.json`, a `quarantined` receipt, reservation released, evidence untouched) only under a launcher proven dead on this host: an unreadable ledger (also requiring its recorded supervisor and child dead or absent), a run dir past the launch window with no prelaunch file, or an unrecoverable terminal claim. A launch interrupted before its ledger keeps its run dir and gets a pre-ledger `abandoned.json` (`launch_interrupted`) before release. A dead supervisor's child tip is recovered (`recoverUnpublishedWorktreeTip`, `recovered` then `merged`) only when the bootstrap's `child-exit.json` records this run id and attempt exiting 0, unsignalled, not timed out, between `ledger.startedAt` and the hard deadline; anything else fails closed. A retired-generation dir is skipped by the run-dir loop for the rest of the pass so it never settles the live reservation sharing its id. |
| `run-reconciliation-stale-queue.ts` | Before promotion (#15917), archive `pending.json` byte for byte under a unique `pending.json.stale-*` name and emit a `queue_stale` receipt. With an active reservation, require a proven dead local launcher, a lease expired for over 24 h and no other unfinished run. A live supervisor waiting for admission has no execution deadline yet. With no active reservation, require a pending file over 24 h old and no unfinished runs. To replay intentionally when no reflection is active, copy the chosen archive to `pending.json` in `runtime/reflection/` without preserving its mtime. The next session can then promote it. |
| `run-ghost-active.ts` | Classifies the two wedge shapes the retired-generation rule cannot see: a reservation without launcher identity (legacy record; probed for liveness when a pid survives, reclaimed outright otherwise) and a ledger older than the reservation with no terminal artifact. Classification only; the reclaim is the shared complete-as-failed + promote path and touches no artifacts. |
| `run-temporaries.ts` | Startup cleanup of run/completion JSON temporaries older than 24 hours, including terminal directories. Only complete `.json.tmp-<uuid>` or `.json.tmp-<pid>-<uuid>` suffixes match; durable `.json` records remain intact even when their run ids contain `.json.tmp-`. The PID comes from that same suffix and requires confirmed owner death; fresh files, directories, and live/unknown owners are preserved. |
| `run-reconciliation-sweep.ts` | Orphan sweep at the end of a reconciliation pass: reservation active/pending ids plus every non-terminal run dir are live, and `sweepReflectionOrphans` discards registered worktrees, stray `<epoch>-<runId>` dirs, and `memory/reflection-*` / legacy `reflection/run-*` branches older than the 15-minute grace. Deferred passes never sweep; failures warn through the injected logger and never fail the pass. |
| `run-liveness.ts` / `run-sentinel.ts` | Liveness probes and sentinel waits; the sentinel basename never fires on the relevant watcher path, so waiting degrades to a bounded timeout. |
| `resolve-model.ts` / `model-miss.ts` / `model-preflight.ts` / `model-cost.ts` / `registry-fallback.ts` / `memory-launch-preflight.ts` | Model ladder: ordered candidates with cost-aware model choice, session/thinking inheritance, preflight caching, retry classification (`classifyRetryableModelMiss`). |
| `child-credential-env.ts` / `child-edits-commit.ts` / `child-write-confinement.ts` | Least privilege of the reflection/dream child and the parent-side commit of its edits (#16172, #17576, #16207); see the rules under Conventions. |
| `completion*.ts` | Durable completion records (`runtime/reflection/completions/`): record, deliver, render; `REFLECTION_*_ENTRY_TYPE` constants and renderer registration. |
| `health.ts` / `health-alert.ts` | READ-ONLY derived health over completion records (failure streak, fingerprint, last outcome; `senpi-memory.health` entries). A trailing streak whose newest failure is older than `REFLECTION_HEALTH_STALE_MS` (7 days) reports streak 0 so dormant identities stop alerting; historical fields stay intact. |
| `remediation.ts` | Failure-reason -> user-facing hint mapping. |
| `failure-policy.ts` / `park-alert.ts` | Park policy inputs and surface: `classifyReflectionFailure` turns a finalization decision into memory-core's `{ fingerprint, retryable }` signal (fed to `reservation.complete()` by settlement and the runner), and `emitReflectionParkAlert` announces a parked identity once per session per park episode from the durable `park.json`. |
| `entry-renderers.ts` | Notice-box renderer contract: fields joined with `" · "` (`FIELD_SEPARATOR`), normalized/truncated text, outcome glyph/color/label helpers. |

## Conventions

- Durable state transitions are separated from side effects: claim -> gate -> settle -> reconcile, each behind injectable seams (`now`, process checks, writer locks, reservation ports, subprocess runners).
- Atomic writes everywhere (temp + rename, 0600); tests use `tmpdir()` fixtures with explicit cleanup, real subprocess/filesystem/git seams, and `setDefaultTimeout` for integration cases.
- Races, crash windows, and terminal precedence are pinned by dedicated tests (`run-finalization-race`, `run-finalization-crash`, `run-terminal-precedence*`, `run-reconciliation-handoff`).
- The child gets `read,read_line,grep,find,ls,edit,write,revert_file,delete_file` only: no shell, and never a `--fork` of the parent session.
- Its environment loses repository credentials: the names in `child-credential-env.ts` and every `GIT_*`. Model provider keys stay.
- The child never runs git. The parent stages and commits its edits, gives an emptied note its text back, takes the message from `commit-message.txt` in the run directory, and adds `Agent-ID`. It drops the child's own `Agent-ID` and `Omo-*` lines, except the two the personas ask for (`Omo-Writer: dream`, `Omo-Provenance-Stripped`). A note a hook refuses is put back and named in the commit; when the commit still fails, the worktree is kept (`worktree-kept`) and the failure names its path.
- The parent runs no git command against a worktree whose git administration files the child changed.
- Writes stay inside the child's own worktree, outside its `.git`, plus the commit message file. A new file there must be a `.md` note or a skill file and never one named for the commit message, so the message is not committed as memory. Reads stay inside that worktree and the run's input files, and only senpi's own `read`, `grep`, `find` and `ls` work, plus the guard's `read_line` for a line over the size `read` can return. `write-confinement.mjs` enforces both and is loaded with an explicit `--extension`, so it holds under `--no-extensions`, with the sandbox off, and on Windows.
- senpi only warns when an extension fails to load, but exits on an unknown option before the session starts. The guard registers `--omo-write-confinement` as its last step and the parent passes it, so a child whose guard is not in force sends no model request and runs no tool. A run with no guard script was launched before the parent committed and can still be pending after an upgrade: its child committed itself, so it goes to the completion gate as it is.
- That extension fails closed for every file tool on a senpi without the filesystem policy API, and it guards `apply_patch` separately because that tool bypasses the policy.
- The extension also keeps existing notes (#16207): `write` only creates files, `read_only: true` notes stay as they are, and only a dream changes `notes/facts/`. The completion gate (`completion-protected.ts` in memory-core) restores what still got through.
- Inside the memory area the OS sandbox grants only the active run's worktree and session directory, never the parent repository or a shared parent directory. Outside it, the child also gets the engine's agent directory.

## Anti-patterns

- `health.ts` must never write - no transcript entries, no notifications, no nagging from a frozen burst.
- Never hide a pre-spawn resolution cause behind `child-stderr.log`; no child ran in that path.
- Never publish failed-child output into the memory repository; keep the cursor retryable.
- Abandoned runs must never be published; matching published outcomes win races.
- Non-retryable model failures must not consume the model chain. Provider names are assumed `/`-free; model ids may contain `/` (`model-preflight.ts`).

## Commands

```bash
bun test packages/omo-senpi/src/components/memory/worker
tsgo --noEmit -p packages/omo-senpi/tsconfig.json
```
