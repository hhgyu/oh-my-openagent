# OpenCode V2 decisions

Status: active

Branch: `feat/opencode-v2-host-scaffold`

Date opened: 2026-10-21

## Purpose

This file records the decisions for the additive OpenCode V2 host. It is the source of truth for scope, architecture, known gaps, and verification. If a later change contradicts a decision here, update this file in the same PR and explain why.

## Context

OpenCode 1 and OpenCode 2 use different plugin APIs. The normal package entry now loads native OmO agent registration and bootstrap RPC through its OpenCode 2 `setup` entry. The V1 runtime remains behind the `server` entry. The project has declined a full upstream V2 port and points users to OmO Native for the complete experience. This branch is a downstream implementation of the current OmO Native runtime for OpenCode 2, preserving source-backed V1 compatibility.

A public reference port exists at `fazulfi/omo-v2` on branch `port/v2`. It is used as behavioral and API reference material, not as a dependency. Its published parity matrix covers an owner-used subset. The current Native inventory defines this branch's target; the reference subset and legacy V1 parity do not define its limits.

## Scope

In scope:

- The OpenCode plugin entry, tools, tool hooks, prompt and context hooks, agents, commands, MCP servers, skills, configuration, background orchestration, team mode, monitor, OpenClaw, and the TUI.
- V1 coexistence. The V1 entry stays unchanged and continues to load on OpenCode 1.
- A real-host parity matrix and an isolated QA harness.
- Local computer use (the `computer` tool, its eval prelude and the desktop service over the desktop engine) and threads between sessions, by user decision (D-038).

Out of scope:

- The `omo` CLI and the OmO Native binary. Local computer use reuses the desktop engine an OmO Native install provisioned; the V2 host never ships, downloads or installs one (D-038).
- The Codex and Senpi adapters.
- Desktop application code, the device service, `omo remote`, and the computer v3 relay carriers and fleet (blocked on a device-service adapter for OpenCode sessions, D-038).
- Publishing a new npm package or changing the release workflow.

## Architecture

The V2 host lives in `packages/omo-opencode/src/v2/`. It is a sibling of the V1 source, not a wrapper around it.

```text
packages/omo-opencode/src/v2/
  index.ts              V2 Plugin.define entry and cleanup composition
  managers/             V2-native background, skill MCP, monitor, tmux managers
  tools/                tool registration and execution
  hooks/                tool, prompt, context, compaction, event, fallback
  agents/               agent definitions and dynamic prompts
  config/               .omo/omo.jsonc loading and domain transforms
  commands/             command registration
  mcp/                  built-in and configured MCP servers
  skills/               shared, user, project, and runtime skills
  orchestration/        background agents, todos, goal, boulder, team, monitor
  tui/                  OpenCode 2 TUI entry
  compat/               event, message, and schema adapters
  rpc/                  diagnostic RPCs
```

The V1 source continues to live in `packages/omo-opencode/src/` and is bundled to `dist/index.js` and `dist/tui.js`. The V2 server is bundled to `dist/v2/index.js`; a V2 TUI entry remains pending. The normal package entry exposes the existing V1 `server` and delegates its V2 `setup` to the same native setup as `dist/v2/index.js`. The native V2 implementation uses the public V2 SDK, harness-neutral workspace packages and proven pure public Native seams; it does not invoke the V1 pipeline.

## Decision log

### Task tool field diagnostics (2026-11-12)

Native task and team inputs use the shared senpi-task validator. Invalid input reports `invalid_arguments`, offending `fields`, `expected_fields`, and schema issue paths without copying argument values. Senpi validates in `prepareArguments` before host coercion. V2 validates in the raw `execute.before` hook and in its public and kernel decoders.

The V2 public transport schema preserves additional properties recursively. OpenCode 2.2.6 Code Mode otherwise discards unknown fields before plugin hooks, preventing a diagnostic from naming them. This transport allowance is not execution permission: the canonical schema rejects unknown fields before any Native operation. The public runtime filter still enforces every canonical constraint. Shared task argument normalization remains intentional and runs before validation.

### D-001: additive dual host

Decision: keep V1 untouched and add a separate V2 host.

Rationale: the project requires zero V1 regressions and the maintainer rejected a V1 import of V2 SDK code. The V1 server export stays independent; both the normal package entry and the separate V2 export reach native V2 setup.

Status: accepted.

### D-002: V2-native host, not a V1 bridge

Decision: implement against the V2 domains directly. Do not translate the V2 context into the V1 plugin context and replay the V1 pipeline.

Rationale: the bridge approach has known semantic holes in command interception, compaction, message identity, and TUI slots. A native host gives each feature an explicit V2 mapping.

Status: accepted.

### D-003: exact current SDK and host runtime identity

Decision: author against the exact `@opencode/plugin` 2.2.6 pin and validate on the installed OpenCode 2.2.6 host. The V1 `@opencode-ai/plugin` and `@opencode-ai/sdk` pins remain 1.18.31. Local Effect types use 4.1.0 with an `effect` peer range of `^4.0.0`; runtime SDK and Effect imports, including public subpaths, stay external so the host supplies their shared instances.

The normal root loads V2 setup lazily through split chunks. Node can import its V1 `server` and named `omoPlugin` without the V2 SDK present; both normal-root V2 setup and `./v2` use the host SDK. Isolated real-host and emitted-bundle checks establish this foundation, not full Native parity.

Status: accepted and verified on 2026-11-08.

### D-004: no V1 imports in the V2 host

Decision: `packages/omo-opencode/src/v2/` must not import `@opencode-ai/*` or the V1 plugin pipeline. It may import harness-neutral workspace packages.

Rationale: the V1 SDK types and client semantics differ from V2. Allowing them in the V2 host would reintroduce the bridge problems and make the host boundary unclear.

Status: accepted.

### D-005: configuration is projected through transforms

Decision: `.omo/omo.jsonc` remains the source of truth. Load and validate it in memory with `omo-config-core`; the agents transform rereads it when the host replays registrations on reload. Apply it through `agent.transform`, `command.transform`, `mcp.transform`, `provider.transform`, `model.transform`, `tool.transform`, and `skill.transform`. Do not rewrite the user's config file.

Rationale: V2 has no single `config` mutation hook. Per-domain transforms are the supported surface. In-memory normalization preserves rollback and avoids destructive config edits.

Status: accepted.

### D-006: agents use native transform upsert

Decision: register all eleven OmO role agents through `ctx.agent.transform` and `AgentEditor.update`. The host inserts an absent ID before invoking the update callback; markdown files and a V1 bridge are unnecessary. Hide existing host `build`/`builder` picker entries when a selectable OmO implementation agent is active, and hide `plan` when selectable Prometheus is active. Demote those hidden builtin entries to `mode: subagent`, retaining them for explicit and internal dispatch; without active replacements their native modes remain unchanged. Leave unrelated agents and the configured default untouched: the host skips hidden defaults and selects the first available primary agent; without an enabled replacement, builtin visibility remains unchanged. Dispose the registration on shutdown and roll it back if later setup fails.

Configuration: the core unified loader owns user and walked project `.omo/omo.json[c]` discovery, JSONC validation, harness/profile precedence and model catalog expansion. Shared `agents` fields are supported; OpenCode-only `displayName`, modes, `permissions` rule arrays and `disabled_agents` belong in `[opencode]`. Canonical `permission` maps also project to native rules. Historical `bash` permissions, tool toggles and denylist entries additionally target the native `shell` action; `write`/`apply_patch`/`patch` target the native `edit` permission and delegation aliases target `subagent`. Original action rules remain for older hosts. Read-only and planner restrictions explicitly deny native `shell` after user allowances. `models[0]` is the primary model when an ordered chain is set; fallback execution is not part of this slice. Unconfigured models inherit the host selection. The supplied SDK maps `displayName` to agent `name`.

Roles: Sisyphus, Hephaestus and Atlas are primary execution agents; Prometheus is a primary planner allowed to edit Markdown only under `.omo/plans/`. Sisyphus Junior is a bounded subagent with delegation denied. Oracle, Metis, Momus, Librarian, Explore and Multimodal Looker are read-only subagents with shell, mutation and delegation denied. Restrictions are appended after configured allowances and therefore remain effective. Role prompts describe only tools the session exposes (including goal and delegation tools when registered) and require a turn to end with the work done or a resume arranged, never on a promise. Model calibration follows Native and V1: on every model request a `session.hook("context")` replaces the registered built-in role text of Sisyphus, Hephaestus, Atlas, Sisyphus Junior, Prometheus, Oracle, Metis and Momus with the Senpi core for the request's model (`resolvePreset` auto, else the dynamic prompt, with the request's tools as its inventory) followed by the role; Hephaestus on a standalone preset (`gpt-6.2`) receives the core alone. Only agents registered with their stock prompt are rebuilt, and only the system part that starts with it, so a user `prompt` override stays as written; `prompt_append` stays after the core and role; Explore, Librarian and Multimodal Looker keep their roles without a core. Every role ends with V1's refusal rule, stated once: the role's copy is dropped when the core states it. An owned task child that narrows its tools after the hook refreshes the prompt so the inventory matches. The plugin option `omo-agent-model-prompts-enabled: false` turns the rebuild off.

Status: native registration, configuration projection and cleanup covered by behavior tests. Real installed host evidence is captured separately under `.omo/evidence/20261107-v2-agents/`; registration alone does not establish full V1 parity.

### D-007: one ordered context composer

Decision: all context mutation runs through one ordered `session.hook("context")` composer. The order is:

1. runtime agent prompt reconciliation
2. skill and category catalog
3. rules and AGENTS.md injection
4. keyword and mode detection
5. BTW, team, and monitor context
6. tool-pair and message repair
7. model parameter and header projection

Rationale: multiple independent context hooks would produce order-dependent message corruption. One composer makes ordering explicit and testable.

Status: accepted.

### D-008: identity-safe message writes

Decision: when adapting V2 context messages to a transform view, keep a `WeakMap` from the view to the source message. Never write transformed messages back by array index.

Rationale: inserting or removing a message by index moves content between neighboring messages and breaks tool-call/tool-result pairing. A prior bridge implementation hit this bug.

Status: accepted.

### D-009: tools use the V2 tool domain

Decision: register tools with `ctx.tool.transform` and intercept calls with `ctx.tool.hook("execute.before")` and `ctx.tool.hook("execute.after")`. Convert tool input schemas to the V2 JSON schema shape at registration.

Rationale: this is the direct V2 surface for tools and per-call guards.

Status: accepted.

### D-010: own commands only

Decision: register all OmO commands through `ctx.command.transform`. Do not promise interception of third-party slash commands. Own commands implement their behavior directly.

Rationale: the V2 command editor adds commands but does not expose a general pre-execution hook. A documented limitation is better than a silent behavior change.

Status: accepted.

### D-011: compaction uses the session hook

Decision: use `ctx.session.hook("compaction")` for compaction context and todo preservation. Implement auto-continue with an event-driven resume path. If the host cannot support a safe resume, document the limitation at startup.

Rationale: V2 does not expose the V1 `experimental.compaction.autocontinue` flag. The behavior must be rebuilt, not assumed.

Status: accepted. Auto-continue design is pending.

### D-012: todos use session metadata

Decision: store OmO todos in session metadata under a reserved key. Do not assume a native V2 todo API.

Rationale: the V2 client surface does not expose the V1 todo store.

Status: accepted.

### D-013: TUI uses the V2 slot and keymap API

Decision: use `ctx.ui.slot`, `ctx.keymap.layer`, `ctx.data`, `ctx.storage`, and Solid rendering. Do not use raw stdin or renderer internals.

Rationale: the V2 TUI context is the supported surface and is richer than the V1 TUI API object.

Status: accepted.

### D-014: no toast dependency

Decision: do not require a toast API. Route user-facing notifications through the TUI notification surface when available, otherwise log them.

Rationale: V2 has no stable toast API. Missing toasts must not break a tool or hook.

Status: accepted.

### D-015: typed event subscriptions with an explicit name map

Decision: subscribe through the V2 event domain and keep a checked V1-to-V2 event name map. Test renamed and split events.

Rationale: V2 event names and payloads differ from V1. A wildcard assumption would silently drop events.

Status: accepted.

### D-016: model catalog is lazy

Decision: do not snapshot the model catalog during setup. Resolve models and fallbacks lazily after catalog updates.

Rationale: the catalog is empty at setup and populates asynchronously. A setup-time snapshot sends agents to the wrong fallback.

Status: accepted.

### D-017: QA is real-host and isolated

Decision: every slice needs an isolated OpenCode 2 run with its own `HOME` and XDG roots, a behavior assertion, and evidence under `.omo/evidence/`. Unit tests are necessary but not sufficient.

Rationale: the repository QA contract requires proof on the real harness. V2 plugin load alone does not prove feature behavior.

Status: accepted.

### D-018: upstream divergence

Decision: this is a downstream branch. Do not open a full-port upstream PR. If a slice is upstreamable, keep it additive and V1-neutral.

Rationale: upstream has declined the full port and paused the dual-host track. Pretending otherwise wastes review time.

Status: accepted.

### D-019: license and provenance

Decision: preserve the repository license and third-party notices. If code is adapted from `fazulfi/omo-v2`, record the source and attribution in the file header and this document.

Rationale: the reference fork is public under the same license family. Attribution is required and provenance must stay auditable.

Status: accepted.

### D-020: atomic PR slices

Decision: deliver the work as small PRs. The first PR is the scaffold. Each later PR owns one subsystem and flips its parity rows.

Rationale: a full port in one PR cannot be reviewed or tested. The project's review workflow requires small, independently verifiable slices.

Status: accepted.

### D-021: build outputs are additive

Decision: add a `v2-index` build node that emits `dist/v2/index.js`. Add `v2-tui` when the TUI slice lands. Keep the existing build nodes; the normal `index` entry now reaches the native V2 setup as well. The `tui` and `cli` build nodes are unchanged.

Rationale: V1 and V2 must remain independently buildable and rollback-safe.

Status: accepted.

### D-022: rollback stays one config change

Decision: both `dist/index.js` and `dist/v2/index.js` register native V2 agents. To roll back this slice, restore a prior plugin build; changing between those two current entry paths does not disable registration. No user config is rewritten.

Rationale: a failed V2 deploy must not require a rebuild or a config migration.

Status: accepted.

### D-023: the entire current Native runtime is canonical

Decision: use the entire current OmO Native runtime as the target, including its engine facilities. The private source inventory records 248 rows across 34 components and 57 engine groups. The eleven existing legacy roles remain provisional compatibility entries, not the new Native architecture. Preserve aliases only where current source establishes them. Existing live agent-registration and visibility evidence remains valid for that slice.

F05 tool-kernel, F06 owned-session/settlement, and F07 config/model/prompt libraries are staged foundations. Their tests and isolated probes do not make them production Native features or complete the task runtime. Activation requires the canonical consumers, durable ownership and one event/turn normalizer and arbiter; real failure, retry, abort and manual-compaction checks remain gates.

### D-024: public host boundaries and reusable Native seams

Decision: treat `experimental.idle` as the successful model-work boundary immediately before idle: admitted input can continue the same execution. It is not generic Native `agent_settled` and does not cover failure, interruption or manual compaction. Admission is distinct from consumption and terminal outcome. `ctx.session.context` supplies current context, not full transcript history. Missing history/inbox/log operations require an explicitly granted public client binding; never inspect private host APIs, scrape auth files or select a convenient global server. Headless child lifecycle must remain independent of GUI availability.

The pure public `@code-yeongyu/senpi/prompt-presets` seam is ported behind an internal adapter (`v2/host/prompt-preset.ts`); the agent model prompts (D-006, `v2/agents/model-prompt.ts`) use it at runtime. Future codemode reuse must prove the public factory's complete import closure is suitably pure; its narrow signature alone does not establish that. Worker/process mode is not hostile-code isolation; QuickJS WASI isolation needs its own verification. Bunshin redistribution remains restricted to its existing license grants: use an authorized service or a host-equivalent backend rather than copying restricted assets into OpenCode or core. These are source-backed constraints and future integration obligations, not feature claims.

### D-025: child custody uses a durable transactional journal

Decision: the OpenCode child backend has a concrete Bun SQLite journal with full synchronous commits, a dedicated application/version marker, insert-only claims and revision fencing. A claim for existing custody must advance revision even for the same owner. An independent owner can recover only after explicit release or verified process death; PID liveness alone never establishes a different process lifetime. Unknown ownership remains unavailable. Reopening preserves input admission receipts and never authorizes automatic replay.

The database path is trusted private application state, never model input. No-follow opening and ancestor/sidecar checks reject links; this does not claim isolation from a hostile OS user changing filesystem objects concurrently. Join backend work before closing its journal. The port is real-host and process-crash tested, but root registration, canonical task consumers, event normalization and settlement arbitration are still required before activation.

### D-026: activate the completed Native LSP and mutation subset

Decision: the default and explicit V2 entries now register the six Native LSP tools plus mutation formatting and post-edit diagnostics. Common `formatOnMutation` settings apply. The Native flag identities `omo-senpi-lsp-tools-enabled` and `omo-senpi-lsp-post-edit-diagnostics-enabled` are retained as boolean plugin options; disabling LSP also disables its mutation processing, matching Native registration order.

Only actual host callbacks supply tool/session/message/agent authority. The adapter wraps the real `patch` callback and normalizes its `patchText` for the shared Native formatter; it does not create nested host tool events. File reads and Git/probe/formatter commands use the caller's permission source and lifetime. Owned LSP formatting/diagnostics share a client and refuse stale snapshots, with no global daemon inference. Real notices and post-format diagnostics enrich the model's tool result. A failed postprocessor reports that the original edit was committed; it does not blindly overwrite a concurrent edit to claim rollback.

Workspace mutators, including rename, serialize while the shared edit-plan reservation is incomplete. This is an ordering boundary, not a claim of cross-process filesystem locking. External/unknown automatic-processing scopes retain the original host operation and report that processing was skipped. Comment checking, the other Native hooks, canonical profile consumers, task/team/DAG/workpool and memory/Kibitzer still require implementation and proof. The current Native/Core changes remain local until mandatory Native regression/isolation and delivery gates pass.

### D-027: share Native profile selection without guessing host authentication

Decision: Native's current main-profile resolver, builtin lane table and pure default walk live in delegate-core. Native import paths forward to those public Core subpaths; Native credential rotation/probes, models.json IO, startup provenance, session model application and notices stay in the Native adapter. Existing provider order, exact user-rung matching, explicit declaration exception, launch gates, empty overrides and literal pin behavior remain unchanged. The private workspace's type exports point at real source rather than an absent index.d.ts.

OpenCode binds the same selector/default walk to the actual public model/provider catalog and expanded common config, including exclude_models. Only enabled, provider-listed chat references become candidates. A provider listing is not a custom models.json declaration or a successful credential check. Native reasoning is retained as Native metadata; host variant IDs are reported separately, never guessed from equal names.

The OpenCode facade produces a candidate and authentication unknown; it does not automatically rewrite the main session or host default. Live proof stages an actual owned child with the chosen public reference and verifies the request model and response. Equivalent main-session startup/auth fallback and provenance policy remain P2 work, not a feature silently replaced by catalog-only routing. Actual Native startup selection and CLI pin precedence are verified independently after the forwarding switch. Mandatory Native isolation and delivery gates remain required before committing the affected shared changes.

### D-028: derive child outcomes from owned durable observations

Decision: custody/admission and execution outcomes are separate ports. A private SQLite observation log requires the backend's issued child scope, synchronous current custody-row check and its own binding-token fence. Rebinding preserves observations and invalidates coverage; it never turns historical completion into a fresh task result. Conflicting IDs, corrupt or orphaned records, exhausted bounds, scope loss and incomplete coverage refuse a successful result. This is not a transaction spanning the custody and observation databases.

The direct Promise plugin adapter in OpenCode 2.2.6 does not invoke the advertised onActivity callback. The observer installs the actual task title through the public session API and waits for an observed owned durable event before input admission. It subscribes to all event types for that child. A cursor discontinuity means coverage is insufficient; it does not by itself prove transport loss. There is no private history client or automatic input replay.

Results use real execution-start event IDs, assistant IDs, completed text parts and observed step models. These IDs are not invented host execution IDs. Same-execution continuation returns the last completed assistant response. A repeated assistant start requires its matching scheduled-retry witness; the initial attempt is 1 and its first retry is 2. Tool terminals match observed calls within their step, and unfinished calls cannot imply task success. Counts of observed attempts are distinct from complete executed-tool statistics. Unknown usage remains absent. Raw reasoning, provider error bodies, headers and tool inputs are excluded from this log.

wait() returning, text arriving, a local stop intent, an auxiliary generation, or a control-only compaction execution succeeding cannot establish task success. Empty successful output is an explicit error. Request-kind hooks are metadata, not a fabricated request-to-assistant correlation. Native TaskManager extraction, canonical routing, registered task tools, interruption/detachment and full Stop/Resume remain required consumers of these internal ports; this decision does not activate or claim those features.

### D-029: use joined Effect requests for owned child controls

Decision: the raw child interrupt and detach ports require an opaque cancellation capability produced by the public Effect session bridge. In SDK 2.2.6, direct Promise session methods ignore their options.signal argument. Bare Promise contexts therefore cannot provide these controls or abort-dependent readers; the observer also refuses them before binding, registering hooks or installing its title. This capability records trusted transport composition, not a user permission or host outcome.

The bridge runs thirteen session operations in scoped fibers using the actual plugin's captured Effect context. Abort rejection occurs after the fiber and its finalizers finish. Public protocol 2.2.6 endpoint codecs preserve wire identifiers, attachments, JSON metadata, query values and numeric timestamps. Protocol/schema code bundles with the adapter; Effect and the plugin SDK retain host identity. There is no private client, SDK patch, or abandoned Promise race.

Interrupt requests resume:false and preserves the session and lease. Its actual boolean acknowledgement remains settlement-unconfirmed. Detach revokes only the issued local handle, retires its lease and joins existing child readers before returning; it issues no new host interrupt/wait/remove request. Backend disposal joins tracked parent listings too and excludes detached children from deletion. Explicit recovery renews custody and preserves admission receipts; historical observation is still uncertain and original input is never replayed. Permanent close remains a separate end-and-remove operation. These raw controls do not supply Native's durable Stop/Resume policy.

Durable journal commits and the corresponding local revision update occur in one JavaScript turn through the same synchronous SQLite CAS implementation. Observation requires both synchronous current-row validation and synchronous commit. Both methods must return undefined; asynchronous or non-undefined substitutes are refused before granting observation or admitting new model input. This fixes a reproduced same-owner stale-revision window without relaxing fences or changing the database schema. The observation and custody databases remain separate transactions.

This completes the internal raw-control prerequisite identified in D-028. Default root Effect composition, the existing Native TaskManager extraction and consumers, canonical routing, task tools and full orchestration remain separate implementation and verification work. Candidate-loader proof alone does not establish their activation.

### D-030: activate the scoped Effect producer at both V2 roots

Decision: normal and explicit V2 entries expose effect beside the existing setup. The normal root keeps its V1 server and named omoPlugin identity. Its Effect runtime load remains inside an invocation-only thunk followed by a lazy V2 import, so importing the V1 root requires no optional V2 SDK or Effect runtime. Installed OpenCode 2.2.6 chooses effect when both fields exist. The Effect route requires that verified version before registering domains; legacy setup remains available without claiming equivalent cancellation for a raw Promise context.

The genuine Effect program acquires the scoped session API before composing existing Promise components through the SDK's public fromPromise adapter. The verified API overrides mapped session methods after the original session spread. Its owner pretracks requests before host callbacks can start or reenter teardown, combines owner and caller cancellation, and closes against new calls when its Scope finalizer runs. Later component finalizers may perform permanent cleanup first; the owner then aborts and joins remaining mapped request fibers and asynchronous finalizers. No fake Effect environment or private client is introduced. Other SDK domains are not silently assigned this session-specific cancellation contract.

Current emitted normal and explicit entries select Effect and retain their existing working-tree agent, LSP and mutation behavior. The same emitted normal entry retains actual V1 agent/tool/model behavior. A separate SDK file-watcher replacement probe delegates the emitted production Effect function a genuine public session wait behind an active mutation authorization. An explicit release barrier proves request finalization precedes old Scope completion and replacement activation; the old file operation never runs. The independent producer commit excludes the still-gated C02 mutation setup and its dependent integration-test block, while their working-tree integration proof is retained separately.

This activates the transport prerequisite; it does not register Native task tools or complete the existing Native TaskManager extraction, canonical model/auth routing, durable Stop/Resume, teams/DAG/workpool or memory/Kibitzer. Those remain required under the full Native parity goal.

## V1 to V2 mapping

| V1 surface | V2 surface | Notes |
|---|---|---|
| `PluginModule { id, server }` | `Plugin.define({ id, setup })` | Separate entry, not a V1 wrapper |
| `config` hook | domain `transform` calls | No single config hook |
| `tool` record | `ctx.tool.transform` | Schema conversion at registration |
| `tool.execute.before/after` | `ctx.tool.hook` | Direct mapping |
| `tool.definition` | `ctx.tool.transform` update | Per-tool definition changes |
| `chat.message` | `ctx.session.hook("prompt")` | Prompt and command detection |
| `chat.params` | `ctx.session.hook("context")` options | Provider-specific knobs |
| `chat.headers` | `ctx.session.hook("http.request")` | Request headers |
| `experimental.chat.messages.transform` | `ctx.session.hook("context")` | Identity-safe writes |
| `experimental.chat.system.transform` | `ctx.session.hook("context")` | System parts |
| `experimental.session.compacting` | `ctx.session.hook("compaction")` | Context and todo preservation |
| `experimental.compaction.autocontinue` | event-driven resume | No direct flag |
| `command.execute.before` | `ctx.command.transform` for own commands | Foreign interception is a gap |
| `event` | `ctx.event.subscribe` | Typed events and name map |
| `config` agents | `ctx.agent.transform` | Native update upserts absent IDs |
| `config` commands | `ctx.command.transform` | Add commands |
| `config` MCPs | `ctx.mcp.transform` | Add and override servers |
| `config` providers/models | `ctx.provider.transform` / `ctx.model.transform` | Lazy catalog |
| `config` tools | `ctx.tool.transform` | Enable, disable, trim |
| `config` skills | `ctx.skill.transform` | Shared and runtime skills |
| TUI slots and keymaps | `ctx.ui.slot` / `ctx.keymap.layer` | No raw stdin |

## Parity matrix

The matrix records behavior tests and captured real-host assertions. Each row has a status and an owning slice; a live QA pass does not silently convert an automated test TODO into a pass.

| Row | Behavior | Owner | Status |
|---|---|---|---|
| 1 | V1 entry loads unchanged | scaffold | pending |
| 2 | V2 entry loads and exposes `id` + `setup` | scaffold | pending |
| 3 | `omo.status` RPC returns the bootstrap response | scaffold | pending |
| 4 | `glob` tool call | tools | pending |
| 5 | `grep` tool call | tools | pending |
| 6 | tool execute before/after hooks fire | tools | pending |
| 7 | prompt hook sees and mutates a prompt | prompt | pending |
| 8 | context hook mutates system and messages | prompt | pending |
| 9 | tool-call/tool-result pairing survives a message insert | prompt | pending |
| 10 | compaction hook preserves context and todos | prompt | pending |
| 11 | agents list contains the OmO agents | agents | unit pass; installed 2.2.6 live pass |
| 12 | agent dispatch reaches an OmO agent | agents | installed 2.2.6 live pass; automated live test pending |
| 13 | unknown agent returns a clear error | agents | installed 2.2.6 live pass; automated live test pending |
| 14 | commands list contains the OmO commands | commands | pending |
| 15 | built-in MCP servers connect | mcp | pending |
| 16 | shared skills load | skills | done (D-047) |
| 17 | config projects agents, commands, MCPs, and skills | config | pending |
| 18 | background task spawn/collect/cancel | orchestration | pending |
| 19 | todo write/read roundtrip | orchestration | pending |
| 20 | goal and boulder continuation | orchestration | pending |
| 21 | model fallback moves to the next model | orchestration | pending |
| 22 | team mode mailbox and tools | orchestration | pending |
| 23 | monitor lifecycle | orchestration | pending |
| 24 | TUI sidebar slot renders | tui | pending |
| 25 | TUI keymap layer dispatches | tui | pending |

### Agent slice evidence (2026-11-07)

The isolated installed OpenCode 2.2.6 host loaded the normal `dist/index.js` entry. `GET /api/agent` returned the enabled OmO roles alongside the preserved host Build agent; the configured disabled role was absent. A real Sisyphus prompt reached the loopback mock provider with `QA_AGENT_SENTINEL`, and session-message readback identified the completed Sisyphus assistant response with `finish: stop` and `OMO_AGENT_DISPATCH_OK`. Dispatching `omo-unknown-qa` produced the host's `Session.AgentNotFoundError`.

Local evidence under `.omo/evidence/20261107-v2-agents/` includes `dispatch-http.json`, `dispatch-run.txt`, `dispatch-server.log`, `dispatch-summary.md` and artifact hashes in `dispatch-hashes.json`. All twelve live checks passed. The real database session count remained 4733 before and after; the server and mock stopped and the sandbox was removed. The fixture uses the installed host's provider schema, recorded in `installed-openapi.json`, and a loopback provider with QA-only credentials.

A reviewer forced the native `shell` tool and reproduced a read-only Oracle bypass before this action mapping fix. The corrected real-host probes reject the same forced call for Oracle even with explicit shell allowances, and reject Sisyphus shell execution when canonical `permission.bash` is denied. Captures `permission-fixed-oracle-http.json` and `permission-fixed-sisyphus-http.json` record tool error states, no completed shell execution, unchanged session counts and cleanup. This proves enforcement uses actual host actions rather than prompt-only restrictions.

The builtin-visibility correction is verified separately in `visibility-enabled-http.json` and `visibility-disabled-http.json`: Build and Plan are hidden with enabled replacements, a no-agent session completes under Sisyphus, explicit Build selection remains accepted, and disabling every OmO role leaves builtins visible with default completion under Build. OpenCode defers no-agent session selection until prompt execution, so the assertion reads the completed assistant agent rather than expecting a stored agent at creation. Both probes preserve the real session count and clean up their servers and sandboxes.

The automated agent-list parity test passes. The dispatch and unknown-agent unit TODOs remain until the real-host driver is integrated into the automated test harness; the live evidence above establishes their observed behavior without claiming those TODOs passed. OmO tools, hooks and orchestration remain outside this completed registration slice.

## Known gaps and mitigations

| Gap | Mitigation | Status |
|---|---|---|
| No general slash-command interception | Own commands register their behavior; foreign interception is documented as unsupported | accepted |
| No compaction auto-continue flag | Event-driven resume; if unsafe, log a startup warning and leave auto-continue off | open |
| No single config hook | Per-domain transforms with in-memory config | accepted |
| Agent registration | Native editor update upserts absent IDs | resolved |
| No toast API | TUI notification or log | accepted |
| No native todo API | Session metadata | accepted |
| No `session_prompt` TUI slot | `prompt.footer` plus reactive data | accepted |
| Model catalog empty at setup | Lazy resolution and catalog updates | accepted |
| Event renames and splits | Explicit checked event map | accepted |

## QA plan

Every slice runs:

1. Unit tests for the new modules and the parity rows it owns.
2. `bun run typecheck:packages`.
3. A real OpenCode 2 run in an isolated home and XDG sandbox.
4. A behavior assertion for each flipped parity row.
5. Evidence written under `.omo/evidence/<date>-<slug>/` and summarized in the PR body.
6. A V1 regression check that the V1 entry still loads and still exposes `server`.

The real-host harness uses the installed OpenCode binary, a temporary config root, and a temporary data root. It never reads or writes the user's real OpenCode database.

## Open decisions

- The exact auto-continue mechanism after compaction.
- The minimum TUI surface for the first TUI slice.
- Whether the V2 host ships as a package `./v2` export, a separate `dist/v2` directory, or both. The current plan is both: the export for package consumers and the directory for local plugin configs.


## Temporary Native task kernel support edge (2026-11-08)

The OpenCode V2 owned-session task consumer may depend directly on the narrow senpi-task/manager-kernel export. The existing TaskManager remains the sole manager; Native wrappers keep defaults. Owned-session identity, uncertainty, admission and lifetime are explicit ports. Core never imports an adapter. Full pause/resume, continuous observation recovery and execution-mode parity remain explicit capability requirements, not implied by this internal binding. No public task namespace is enabled merely by this edge.


## Staged completion admission journal (2026-11-09)

The OpenCode completion path keeps canonical Native notification epochs separate from host input admission. A dedicated completion-intent journal will record queued custody, dispatching uncertainty, accepted input and unfinished canonical bookkeeping. Dispatching must be durable before the original SDK invocation; accepted bookkeeping follows a genuine validated SDK admission response. Queue acceptance, input admission and model consumption are different observations. An uncertain input must not become a new submission merely because a callback, component or process restarted; a later genuine ACK can repair the same intent without resending it.

Logical source uniqueness uses stable task/run/receiver identity in the trusted project journal namespace. Journal owners, revisions, claims, lease and registry generations and host versions are historical custody checks, not material for minting a new logical source after recovery. Accepted or uncertain membership remains reserved; definitive non-admission retry requires an explicit atomic attempt and bookkeeping policy. The existing child-custody journal and its schema remain unchanged.

A journal row or ownership claim is not parent notification authority. A separate restricted grant must come from the actual Kernel registry, exact receiving lease and genuine accepted Native task/run custody; persisted task data, a retained raw caller or a future-start permission cannot supply it. New-dispatch revocation and already-owned transport/receipt cleanup remain distinct, and resource release must join that cleanup. Trusted state-path checks do not claim isolation from a hostile OS user changing filesystem objects concurrently.

This is a staged internal foundation. The journal, authority and actual host completion owner must pass their scoped tests and isolated real-host gates before activation. It does not register a public task namespace, establish SDK idempotency or remote-incarnation proof, or complete the Native runtime port. Missing public receiver-query, lifecycle/state and recovery evidence remains explicit; no private host API, guessed server/auth binding or fabricated receipt fills those gaps.


## Temporary completion eligibility support edge (2026-11-09)

The private V2 parent-notification authority may import the existing pure `senpi-task/src/completion/routing.ts` helper `shouldNotifyRecord` directly while the actual task kernel remains in adapter support. It uses the same Native notification eligibility, including externally caused interrupted tasks; it does not copy that algorithm, load the wide Native/SDK barrel or add a new package dependency/export. Native source behavior stays unchanged. This narrow dependency is temporary until its real reusable boundary moves; it is not a Core facade or public background-notification activation. The separate authority, actual custody readers, parent lifecycle and delivery integration still require their own implementation and real-host evidence.

## Durable parking of guarded Native children on close (2026-11-10)

Native shutdown semantics suspend descendant children; they are never ended on plugin unload/reload. A guarded owned child is therefore PARKED on detach: the runner revokes and joins its original guard admissions, Effect fibers and any original Promise producer custody, the backend interrupts the child (`resume:false`) and waits for host idle, then updates only that child's OWN session through the joined public `session.update` with its original rules plus a wildcard deny rule appended last and an own namespaced metadata marker (`omo.native-task.parking`), reads the session back, and checkpoints a parking descriptor in the SAME child journal. Parked is not closed: the record phase stays truthful. The backend mints an opaque WeakMap receipt, and the guard's distinct `retireParked` accepts only that receipt after its original work has joined, keeping the owned-ID deny tombstone. Close then completes.

The public update has no expected revision, so conflict detection is optimistic, not compare-and-set: a rule, agent or metadata change OBSERVED during quiescence, before the write, or on readback records a `conflict` descriptor, keeps custody and fails close with an explicit error. Observed user changes are never overwritten. An external last writer between the final read and the update remains possible and is not certified. Parked children admit no input or plain execution recovery; only the fresh-action restore below lifts the deny, and explicit END cleanup still removes them.

## Fresh-action restore of parked guarded children (2026-11-10)

A parked guarded child is revived only inside a genuine CURRENT parent action (public `task_send`, or explicit recover). Before any residency admission, claim or reattach, the runtime rebuilds the persisted spec once and obtains a fresh approval from that call's own G2 authorizer (`authorizeRecovery`: the same pure host-grant selection over the rebuilt `ManagedStartSpec`, no fabricated plan, no rerun of Native model distribution, and the call's real joined `subagent` permission request). Stale pre-reload custody, persisted names or the recorded rule snapshot never authorize; autonomous recovery has no current call and refuses. Owned recovery passes the SAME rebuilt spec object to verification before `beforeLaunch` and the runner claim, and a persona/tool/ancestry/model drift refuses.

The runner reacquires the child under a new guard generation (`renewStage` replaces this guard's joined parked tombstone with a new Scope; a fresh guard after reload begins one), binds the original producer, installs the context policy and observer, and only then restores. The restore checks that the host still shows exactly our deny-last rule and marker, checkpoints `restoring`, writes the recorded original rules (absent restores as `[]`) with metadata minus our marker, reads back, and checkpoints `restored`. If the host keeps an omitted metadata key (merge-patch semantics), only our key is set to `null`. Any other observed difference is a conflict: no write, host rules preserved, durable `conflict`, explicit refusal, and the guard claim stays unretired until explicit END. A failed restore re-parks rather than ending the preserved SDK child. Tool calls capture the guard generation when created, so a lazy Effect of the parked generation stays denied after renewal. Native revive semantics then deliver the new input (`Revived ... (run epoch N)`) through the existing gated prompt path; the original prompt is never replayed.

### D-031: owned children use their actual agent permission identity (2026-11-12)

Status: accepted.

Decision: authorize and stage a named Native persona under the SAME registered OpenCode agent ID, selected from the current host roster. Only an unnamed persona defaults to `build`. Fresh recovery selects the persisted `agentType` again. The existing internal `buildAgentID` field carries this actual approved ID through stage, producer and guard bindings, and the restore identity check; its historical name does not select Build. The parent's genuine joined `subagent` request names the actual child agent, not `build` or a category. A missing or ambiguous named host agent fails before approval or child creation, never falls back to Build.

Evidence: the public `AgentEditor.update` and `Session.create.agent` contracts support this on OpenCode 2.2.6. An isolated capability probe stored `explore` as the session agent and enforced its agent-only `read` deny while Build and Sisyphus stayed allowed. Real Native task QA then reproduced the old Build bypass and verified the named-child fix for both unified `omo.json` rules and OpenCode agent rules, including reload and fresh-action restore. Captures are local under `.omo/evidence/20261112-v2-agent-perms/`.

Registration: derive the additional identity set through Native's actual `resolveTaskAgents` over the same canonical expanded `omo.json` agents record consumed by task preparation. All seven Native builtin overlays and enabled custom definitions get an identity; no manual OpenCode agent entry is required. The existing eleven OmO roles retain their picker behavior. Native-only builtins and custom identities are hidden and fixed to subagent mode, including the planner pair and the three `omo-native-*` reviewers. Disabled definitions are removed. A definition that cannot be projected reports a named, actionable configuration error rather than silently running as Build.

Precedence: the host evaluates its own global and agent rules under the actual child identity; the plugin neither copies those rules into session allowances nor replaces the user's policy. All four Native curated roles receive defaults for the dedicated `omo_native_readonly` and `omo_native_ls` actions before unified user overrides, so the host's builtin Explore wildcard deny does not accidentally remove Native's curated broker. True tool-toggle allows come first, then authored permission arrays/maps in their original order, then false tool-toggle denies. Thus `tools.read: true` cannot weaken `permission.read: deny`, and a permission wildcard/specific allow cannot weaken `tools.edit: false`. Explicit disallowed tools and curated stock shell/edit/delegation denies remain last. The independent Native grant floor and final-leaf guard still narrow every child. The parking wildcard deny stays last until the original child rules and identity pass the existing restore checks.

Rejected: copying agent rules onto Build child session rules. That would duplicate the host's wildcard ordering, default rules, global/agent precedence and reload semantics, and session-written allows could weaken a user deny. Running under the host identity uses the existing evaluator instead.

Verification after coordinator review: the owner regression enumerates the canonical Native roster, including a custom and disabled custom definition, and stages each enabled target under its own genuine approval. With an admitted Native plan-workflow state, `plan-consultant` and `plan-reviewer` pass the actual invocation guard and retain their own staged identities, agent-only read denies and curated shell/edit denies. Real-host custom-agent and picker checks cover the new registration path. Live planner-child QA is blocked by the unchanged pre-existing plan gate, not by registration: V2 supplies no `resolveSkillInvocations` resolver. Per coordinator decision, retain that guard here and port the Native invocation tracker separately (P-45). Exact baseline-source and real refusal evidence is local at `.omo/evidence/20261112-v2-agent-perms/r2/preexisting-plan-gate.txt`.

Compatibility: unknown, disabled or unrepresentable targets still fail explicitly; valid Native builtin and custom targets no longer need separate host registration. An unrepresentable Native-only override, including a malformed model reference, skips only that identity and warns once with its agent and failing fields. Other identities and plugin initialization continue. The actual-child availability check refuses the skipped identity and points to its configuration diagnostics, never falling back to Build. An invalid override for a stock OmO role warns and retains that role's defaults; malformed stock model references retain the existing host-model fallback. A pre-fix parked named child stored as Build is not silently relabeled during restore: its identity conflicts and it must be ended and recreated. Rules intentionally scoped only to Build no longer restrict named children; use a global rule or the actual agent name. Plan-gated agents remain unavailable through public V2 task/DAG calls until the separate P-45 tracker port.

### D-032: a host subagent session is the root of its own OmO children (2026-11-13)
Status: accepted.
Context: OpenCode 2 creates its own subagent sessions with a `parentID`. The task service treated every caller with a `parentID` as a nested OmO child and refused it with `Nested caller has no unique owned root manager` when no live root manager owned it, so task, team and workflow failed inside every host subagent. The rule dates from the first Native task slice (05bf756473) and had no decision record or test.
Decision: a caller with a `parentID` that exactly one open root manager owns keeps the nested path through that root. Otherwise the service walks the actual host ancestry (same directory, at most 32 hops, no cycles) and reads each ancestor's `owned-children.sqlite`. The journal claims every OmO child, with its session id, before `session.create` and never deletes a claim, and an OmO child's host parent is its OmO parent, so its owning root is always a host ancestor. The caller becomes a root, minted exactly like a top-level session, only when no ancestor journal claims it or any session between it and the top-level session, and no in-memory manager in any state owns it. A journaled OmO child without its live root is still refused (it is never promoted after a reload). A host subagent below an OmO child is refused, because a fresh root there would reset OmO depth. An unavailable ancestor, an ancestor in another directory or an unreadable journal row refuses as unverifiable. Ownership is read only from OmO's own durable claims, never from the caller or session metadata.
The root records the host parent it was minted with; a later call with a different parent is refused. Its runtime checks that same parent where a parentless root was assumed: owned ancestry verification, completion notification dispatch targets and the parent wake identity. After a reload, the next call from the same host session reads its journal again and mints the root again, so recovery and parked-child restore follow the top-level path.
Rejected: (b) refusing with a better message. It keeps every OmO tool unusable inside host subagents. Trusting the host `parentID` alone or a session marker was rejected because an OmO child whose root is not active would then be promoted to a root and escape its tree and depth limit.
Limits: OmO children cannot create host subagents (`subagent` is never a child grant and parked children carry a wildcard deny), so host and OmO nesting cannot alternate; each host subagent's OmO tree has its own `max_depth`. The plan gate (P-45) still observes only parentless sessions, so plan-gated agents stay unavailable from a host subagent root. Code eval stays refused in child sessions. See P-46.

### D-033: owned children follow the parent session's permission ruleset (2026-11-14)
Status: accepted.
Context: Native task children follow their parent's approval mode on every change (#12853). OpenCode 2.2.6 has two approval modes. The client mode (TUI `session.permissions: prompt | autoaccept`, `opencode run --auto`) is applied by the client to the whole session family, and an owned child is in its parent's family through `parentID`, so it already follows. The server mode is a session's own `permissions` ruleset: `Session.create` copies the parent's into a child created without one, and a later `session.update` on the parent never reaches the child.
Decision: the owned runner keeps one watch per parent session (`session.permissions` events plus a fresh `session.get`) and links every staged or restored child to it with Native's `ChildParentLink` (`@oh-my-opencode/senpi-task/parent-link`); a push is `session.update` of the child's own rules behind its observation guard. The link stops, and joins a push in flight, before detach (park), end or dispose. A fresh child whose copy differs from the parent's current rules (a change raced its creation) is aligned at once; a recovered child counts as on its parent's mode, so rules written on the child itself, which parking restores exactly, are only replaced by the parent's next change. A failed push is appended to the task log (`task_parent_mode_follow_failed`) and logged, and the next change retries it.
Rejected: aligning a revived child to the parent at once, which would overwrite user rules on the child that parking promises to restore; reporting a failed follow as a parent session message, which would add an internal prompt route outside the prompt gate.
Limits: a parent change made while a child is parked reaches it at the parent's next change. The write has no compare-and-set (P-06). Memory workers never follow (P-53). See P-51.

### D-034: Native thread tools on the V2 host through the shared thread gateway (2026-11-14)
Status: accepted (user decision: same-server and same-machine threads in scope; `omo remote`, relay and cross-device threads out of scope).
Context: Native shipped eighteen eval-only `thread_*` tools (fourteen after #13942 removed the four chat-binding tools) over a SQLite session gateway that lived inside `omo-senpi`. The V2 host may not import an adapter package.
Decision: the harness-neutral half moved to a new Core package `@oh-my-opencode/thread-core` (contracts, error taxonomy, addressing, the gateway store/engine/drain/decision table/relay, completion arms, run context, reply allowance, control and relay tool bodies, the bounded transcript reader); Senpi imports it, behavior unchanged. The V2 host (`v2/threads/`) registers the tools only as owned eval host tools and adapts OpenCode sessions to the gateway ports: `session.list` is the address book, an inbox drain per target admits through `session.synthetic` with a deterministic id (the gateway row is the intent, the host row the ACK, the host dedups a re-post), and the receiver state comes from `session.get`, `permission.list` and session events. Both hosts share `<agent dir>/gateway/gateway.sqlite` (`resolveAgentHome`), so a connector driving `omo thread` sees V2 bindings and outboxes. Reply allowance is a `permission.evaluate` hook that turns only an `ask` into `allow` for a send flagged as a reply to a consumed sender.
Rejected: a V2 copy of the gateway (forks the delivery logic); `session.remove` for `thread_close` (destroys the transcript a Native close keeps); plugin `session.update({ archived: true })` (2.2.6 accepts it without archiving).
Limits: see P-57, P-58 and P-61.
Amendment (2026-11-20, upstream sync): V2 follows upstream #13942 and registers fourteen thread tools; `thread_bind`, `thread_unbind`, `thread_rebind` and `thread_bindings` are removed. The binding store and its receipts stay in thread-core as part of the relay SDK (connectors), and no V2 tool calls them.
Amendment (2026-11-19, user decision): the same thread tools are also `codemode: true` tools, so OpenCode's own Code Mode (`execute`) calls them as `tools.thread_*()`. Native's "eval-only" means withheld from the direct tool list and called from a code cell; OpenCode 2 has two code cells (Code Mode and the omo `eval` kernel), and Code Mode is where a model looks first, the same reasoning as the `computer` tool (P-63). Both surfaces run the one owned tool body (`v2/threads/codemode.ts` adapts the SDK context and result), so gateway rows, receipts, the `thread_send` permission and the reply allowance are shared, and a permission verdict reaches OpenCode unchanged. If another plugin already registered one of the names, none is added to Code Mode and the eval tools stay. The component still loads only while `eval` is enabled (`omo-native-eval-enabled`).
Amendment (2026-11-20, user decision): Code Mode calls have no caller restriction beyond the tool's own permission rules, so a subagent session (a session with `parentID`) and any agent that has Code Mode can use the thread tools. This differs from `eval` (root sessions of the plugin's directory, no read-only roles) and from Native, where task children have no `eval` and so no thread tools. Considered and rejected: refusing Code Mode calls with `eval`'s caller rule.

### D-035: cross-process V2 threads through an omo-owned endpoint registry (2026-11-14)
Status: accepted (user decision: same-machine cross-process threads in scope).
Context: OpenCode 2.2.6 gives a plugin no way to enumerate or address sessions of another `opencode` process, and no access to its own server URL or password.
Decision: each server's thread component starts a loopback-only HTTP listener with a per-start random secret and publishes `{pid, url, secret, socket}` as a 0600 file under `<agent dir>/gateway/opencode-v2-endpoints/`; it withdraws the file at close, and every reader deletes entries whose pid is dead. Peers list, wake, answer and control sessions only through a fixed call whitelist; delivery state stays in the shared gateway store, so the exactly-once and reply rules are the same as on one server.
Rejected: `control.rpc.register` on the OpenCode server (a peer would need the server URL and password, neither of which the plugin receives); a V2 shim of senpi's engine RPC sockets (couples V2 to senpi's endpoint protocol).
Limits: P-62.

### D-036: an owned child's turn settles when its session is really idle (2026-11-14)
Status: accepted.
Context: Native holds a run's outcome until senpi's `agent_idle`, drops it when the child starts another run on its own (a background job, monitor or goal wake) and confirms a held error against the session state and its wake sources (omo#9069, senpi#3262). The V2 owned observer settled on the first `session.execution.succeeded`, so a child that ended its turn waiting on its own background shell was reported completed with its interim text, and the run its job's notice started was lost. A host restart kills such a job and its notice registration; a hard-killed host also left children `resident` under a dead pid that no task verb could reach.
Decision: the held settlement is one harness-neutral core in `senpi-task` (`runners/turn-settlement-core.ts`); both Senpi runners and the V2 observer feed it. On V2 the idle edge is `experimental.idle` with no background work the child itself owns; a run without own input after an owned run continues the turn. A failed run gets no idle hook or status event from 2.2.6 and no hook can continue it, so it settles at once when the child owns no running shell and no input waits, else after the wake run or the bounded confirmation. A local Stop of a held turn settles `cancelled`. The parent's `task`, `task_send` and `task_cancel` calls (genuine current actions, as the fresh-action restore requires) first restore every left-behind child of that parent; a turn held for the child's own background work counts as cut off, so the restored child gets Native's restart continuation. A turn that had already finished with nothing of its own pending is not continued: the restored run settles once with the answer the previous observer retained, after the host reports the session idle. A held answer, like a held error, gets the bounded confirmation once its last own wake source ends.
Rejected: settling a held turn on the host's session idle status, which 2.2.6 does not send to plugins and which ignores background jobs; reporting the held run as completed after a restart (Native `adoptFinishedTurn`), which would report a stale "waiting" answer; reviving left-behind children without a parent call, which the fresh-action restore refuses (decision pending, P-60).
Limits: see P-59 and P-60.

### D-037: left-behind task children are revived when the restarted host serves the project again; a settled child's own run re-opens its task (2026-11-14)
Status: accepted (user decision, 2026-11-14). Supersedes the "autonomous recovery has no current call and refuses" part of "Fresh-action restore of parked guarded children (2026-11-10)" and D-036's wait for a parent task call.
Context: Native revives a session's suspended children at `session_start` (the recovery chain's reconcile, `revival-selection.ts`; host pre-warm only boots their host ahead of it), so a waiting parent gets its answer without acting. V2 restored a left-behind child only inside the parent's next `task`, `task_send` or `task_cancel` call, so a parent that only waited never heard back. Native also re-opens a settled task when its child starts a run on its own (`onSelfResumed`); V2 reported nothing for that run.
Decision: the trigger is the native-task component's startup, i.e. OpenCode's plugin location boot. Senpi runs one host process per session and its start opens that session; OpenCode 2's server serves every session of the project, and its location boot is the first moment any of them is served again, which is when Native's `session_start` would fire for each. A later parent prompt or view would leave a waiting parent silent. Discovery reads the project's own task state directories (each record in the directory its root session hashes to; never when the project is `$HOME`) for owned children still running, pending or paused that a previous host parked or left resident. Each such parent is recovered by a host-originated action (`tool-kernel` `hostAction`: a trusted frame on the parent's lease, no model tool call) that runs the same operation restore as the parent-action path, so both share `restoreAfterReload` and a child is restored and notified once. The fresh approval stays: every revival asks `permission.assert` `subagent` for the child's agent on the parent session with no `source` (2.2.6 sources describe only tool calls) and `metadata` naming the action and the task, so an "ask" rule prompts once per child. A refused revival leaves the child parked and posts one notice to the parent (`msg_omo_revive_` + sha256 of parent, task, run epoch and host pid; delivery steer, resume). For self-resume the owned observer announces a run with model work and no own input after a settled turn; the owned handle re-opens its turn at once (so a fast run is not missed) and fires `onSelfResumed`; Native's manager re-opens the record under the next run epoch and hands it to `bindSelfResumedRun`, which adopts that epoch before the outcome is tracked.
Rejected: reviving at the parent's next prompt or view only (a waiting parent stays silent); reviving without an approval because the original start was approved (stale custody never authorizes, the fresh-action rule this keeps); treating a follow-up's own input or a Stop as a self-resume.
Limits: see P-59 and P-60.

### D-038: local computer use and threads are in V2 scope (2026-11-14)
Status: accepted (user decision, 2026-11-14).
Context: the scope note listed the `omo` CLI, the OmO Native binary and desktop application code as out of scope, which left Native computer use and Native threads unported. The port assessment (local evidence `20261114-v2-thread-computer/assessment.md`) found that local computer use and same-device threads need no surface OpenCode 2.2.6 lacks, while relay delivery, `omo remote`, cross-device threads and the computer v3 relay carriers and fleet need the device service to address OpenCode sessions, which it cannot (it registers senpi agent directories and speaks senpi engine RPC).
Decision: the user moved local computer use and threads into scope (the thread port is D-034). Computer v3, relay carriers, fleet, relay threads and `omo remote` stay out until a device-service adapter for OpenCode sessions exists. Local computer use reuses the shared senpi-desktop packages unchanged: the `computer` tool (and `computer_actions` behind `computer.cua_adapter`) with Native's read/exec tiers as the `computer` permission action with the tier as resource (an "always" answer saves that tier only), the `computer` kernel prelude passed to codemode `kernelPreludes` and reaching the main thread through the owned host-tool bridge, one desktop service per session over the engine child (started on first use, closed at session deletion and plugin dispose, foreground-control grant revoked when a run settles), the intervention policy and the machine-wide interaction lock of the engine, `/computer` and the computer-use skill. The engine is the one an OmO Native install provisioned (`~/.omo/binary-runtime/<version>/` sidecar or the verified release cache) or `computer.engine_path`; without one, the tool refuses with the install action and nothing is downloaded.
Exposure: Native's `computer` is search-exposed. OpenCode 2.2.6 has no tool_search, so the tool is a Code Mode tool (`codemode: true`), absent from the direct tool list and called through `execute`, and eval cells have the `computer` global. See P-63.
Rejected: listing `computer` as a direct tool (every session would carry its schema and safety text, which Native avoids by search exposure); downloading the engine from the omo release (a new distribution path for a V2-only install).

### D-039: every OmO command on OpenCode 2 is `/omo:<Native name>` (2026-11-14)
Status: accepted (user decision, 2026-11-14).
Context: V2 registered most commands under their Native names (`/memory`, `/remember`, `/search`, `/facts`, ...), renamed one (`/memory-init`, because OpenCode 2.2.6 ships `/init`) and dropped one (`/goal`, which collides with OpenCode's built-in `/goal`, P-55). Every further host command can collide the same way, and a user cannot tell OmO's commands from the host's.
Decision: every slash command OmO registers on V2 is `omo:<Native name>`, from one mapping in `v2/commands/namespace.ts`; `/init` is `/omo:init`, `/computer` (D-038) is `/omo:computer`, and Native's `/goal` is ported as `/omo:goal` on the engine's own handler. OpenCode 2.2.6 accepts `:` end to end: `command.transform`, `GET /api/command`, `POST /api/session/:id/command`, the TUI autocomplete (lists `"/" + name`) and the TUI and ACP submit parsers (the name runs to the first whitespace), proven in `.omo/evidence/20261114-v2-omo-commands/`. The old V2 names are removed at once, without aliases. Native (Senpi) names stay unchanged; texts the shared memory code and the senpi engine write keep naming the Native commands, and V2 rewrites each `/<native name>` token where the text leaves V2 (command output, memory tool refusals, sync status, goal footer and tool results, computer tool results and errors, the computer-use skill and prelude documentation, staged skills).
Rejected: `/omo-<name>` (only needed if `:` failed on the host); keeping the bare names with per-collision renames (every new host command can break an OmO command); aliases for the old names (the user asked for none); changing the shared texts in `memory-core` or the engine (Senpi's bytes and output stay as they are).
Limits: see P-64 (data shown by a command is rewritten too; memory repository content is not).

### D-040: no OmO task panel on V2; task children show in the host's own subagent display (2026-11-15, revised 2026-11-16)
Status: accepted (revised).
Context: Native lists a session's background tasks in its task widget from the task records (`status-ui.ts`, `status-row-format.ts`, `job-widget-sources.ts`): a task is live until its record is terminal. PR #73 ported it to V2 as an OmO panel above the prompt (`session.composer.top`, fed by an `omo.task` RPC). The user does not want that list: OmO task children are child sessions, so OpenCode 2's own subagent display (the prompt footer's `N subagents`, the composer Subagents tab, the inline subagent tool row) is where they belong.
Decision: the V2 task panel, its `omo.task` RPC, the task store observer that fed it and the plugin option `omo-task-panel-enabled` are removed. The live widget model (label, live selection, parked state, elapsed time) stays in `senpi-task/src/task-widget.ts` because Native's status rows import it; the row projection and session scope that only the V2 panel used are removed with it.
Rejected: keeping the panel behind its option (the user asked for its removal, not a default change).
Limits: see P-65. OpenCode 2.2.6's subagent display reads only the child session's execution state (`session.execution.*` events and `GET /api/session/active`), and no plugin surface sets it. So a held OmO child (its turn ended while its task waits on its own background work, D-036) shows as finished in the host display exactly like the host's own background subagents, which the host reports completed while their shells still run. This limit is tracked as an upstream request to OpenCode for a plugin surface (register background work on a parent, or a plugin-settable working state) rather than worked around: replacing the host's `prompt.footer`, calling the undeclared TUI `setStatus` or keeping the child busy with model work were rejected.

### D-041: runtime host versions have a semantic minimum, not an exact pin (2026-11-16)

Status: accepted (user decision).

Context: upgrading the installed host from OpenCode 2.2.6 to 2.3.0 caused the Effect root to reject the local plugin before registering its agents. Independent exact-version checks also blocked owned child sessions and Kibitzer. OpenCode 2.3.0 additionally emits `session.step.first-token`; the strict child outcome projector treated that progress event as unknown and refused otherwise completed children.

Decision: the V2 runtime accepts stable host versions satisfying `>=2.2.6`, using Bun's semantic version comparison. The SDK authoring pin stays unchanged. Existing joined-cancellation and backend capability checks remain required. The child outcome projector accepts the observed first-token progress event only inside its existing step identity, ordering and terminal checks; it does not infer completion from progress or ignore unknown events.

Verification: isolated real OpenCode 2.3.0 with a local mock model proves plugin initialization, OmO agent registration, parent responses, owned foreground child completion, and parent interruption joining the child's aborted model request. Session events are captured over SSE. Real session counts and the user's OpenCode configuration stay unchanged. Local evidence: `.omo/evidence/20261116-opencode-230-compat/`.

Limits: a minimum version is an admission policy, not proof of compatibility with every future release. Prereleases are excluded by the stable semver range. Unknown lifecycle events still fail closed. The live verification covers 2.3.0 on Windows; it does not claim a full feature, provider, platform or TUI matrix.

### D-042: the completion journal namespace does not include the host version (2026-11-16)

Status: accepted.

Context: after the host moved from OpenCode 2.2.6 to 2.3.0, every parent `task` call failed with `Foreign completion journal namespace`. The completion intent journal was opened under a namespace hashed from the project directory AND `ctx.app.version`, and the journal refuses any stored namespace that differs. A version bump therefore turned the same project's own journal into a foreign one. Children that were created under the old version also failed with `Agent not found: "sisyphus-junior"` because the new host no longer resolved the agent for a session fenced to the old version.

Decision: the namespace is derived from the directory only. Version fencing stays where it protects a child (`session-backend.ts` validation and the `ref.hostVersion` checks in ancestry, owned-runner, parent-notification-authority and owned-handle). A journal still stamped with a previous derivation is re-stamped in place (`legacyNamespaces`: `2.2.6`, the current host version, and every host version recorded on a persisted owned session), so queued intents are kept; any other namespace still fails. The parent-notification receiver no longer compares `hostVersion`, because a pre-upgrade queued intent still belongs to the same receiver. A child that is running, pending or paused under an earlier host version is settled once: one deduplicated parent notice (`omoTaskHostUpgrade`), then the record is marked lost and stays readable through `task_output`. It is not resumed.

Other per-parent journals were checked: owned-release, DAG wake and team lead-delivery namespaces hash only the directory and root or lead session, so they were never affected.

Limits: an upgraded in-flight child is ended as lost, not resumed under the new host. A foreign namespace that is not a declared legacy derivation still fails closed.

Amendment (2026-11-17): the first build kept neither promise on a live coordinator. Three children of one 2.2.6 batch got the notice, but `task_output` by id and by name answered "No task ... in this session", and the fourth member got no notice at all. Cause: the operation's output listing (`operation-ports.ts`) admitted only rows this runtime owns or released itself, so every stored row of an earlier runtime (the lost ones, and also parked, cancelled and disposed ones) was invisible and missing from the "Known tasks" hint. The fourth member had ended `interrupted` under 2.2.6 with its end never reported; settlement and startup discovery looked only at running, pending and paused rows. Now the output listing also returns every row of the original parent's scope as a read-only snapshot without capturing it (no receipt, so a parked row is still restored only by `restoreAfterReload`). One rule (`upgrade-fence.ts`) decides what an upgrade still owes a parent: an active child ends lost with one notice; a terminal child whose end was never reported (not a parent-initiated cancel, not already reported, not held by the completion journal) gets one notice and keeps its status; a row the first build already ended lost with its notice is only marked. Either way the record's `notified_epoch` is set to its run, which is what keeps the notice once-only. Startup discovery takes the host version and finds those rows too, so the parent hears at startup, not only on its next acting call.


### D-044: keep `parentID` on OmO child sessions; the host's 2.3.0 child report is a known limit until upstream adds an opt-out (2026-11-16)

On OpenCode 2.3.0 the host's `session/execution/subagent-report.ts` posts a `<subagent sessionID=... state=...>` notice into the parent's inbox and wakes the parent after every busy period of any session that has a `parentID`. Its only gate is `child.parentID`; a child without a host `SubagentJob` still reports. OmO creates task children and hidden memory workers with `host.session.create({ parentID })`, so both are treated as host subagents. OpenCode 2.2.6 produced this report only for children of the host `subagent` tool and commands, so it is unaffected.

Measured on 2.3.0 in an isolated sandbox with a mock model: one background OmO task child (waiting on a 40 s background shell) woke its parent three times: a host `state="running"` notice at 0.3 s, a host `state="completed"` notice at 40 s, and the OmO task completion at 40.6 s. A foreground OmO child also got a host notice. A hidden memory worker wakes the user's session on each run. A host `subagent` child reported normally, as intended.

Options considered:
- Create OmO children without `parentID`. Rejected: child permission and question prompts surface on the parent through it, the host session list nests the child under it, the memory binding's child-versus-user distinction in `v2/memory/binding.ts` depends on it, and reclaim and the identity checks in `session-backend.ts` and `ancestry.ts` read it.
- Hide the host notice from the model with the `context` hook. Rejected: the message is still stored and shown, and the wake turn (the cost) still happens.
- No other public 2.3.0 surface exists: `SessionCreateInput` and `SessionUpdateInput` have no flag, and `SessionHooks` has no hook on the report.

Decision: change no product behavior. Keep `parentID` and adopt the upstream opt-out when it ships. Upstream tracks it as anomalyco/opencode #63786 (`reportToParent: false` for plugin-managed child sessions) and #63894 (hidden-agent gate, `metadata["subagent.notify"] === false`). Once either ships, create OmO task children and memory workers with it, keeping 2.2.6 working (the option is ignored there).

Limits: on 2.3.0 the parent receives extra host notices and wakes per OmO child and per memory worker run, in addition to OmO's single task completion notice. OmO's own notice is not dropped and unrelated host messages are not hidden.

### D-045: a restored child settles from the host transcript; an in-process terminal write is retried (2026-11-16)
Status: accepted.
Context: Residuals of D-036 and P-60 (PR #74). (1) A task record lock held past its 1 s holder wait while the child's final answer landed stranded the task in-process: the owned display projection, which appends under that lock, threw and faulted the turn (`owned-display-unavailable`, then `observation-settlement-unavailable` because recording the uncertainty needs the same lock), and a terminal record write that failed only logged. The record stayed `running` with no completion until a later restore (real-host QA on 2.2.6). Senpi leaves such a write to the session's next revival too, but a Senpi session start comes soon; OpenCode 2 revives only at the next location boot. (2) OpenCode 2.2.6 keeps a run going across an in-process `location/reload`, so the park records the run open; the restore read that as cut off and sent the restart continuation even when the run had since finished, costing one extra model turn. (3) A run that started and ended between two observers was recorded by neither, so the retained answer could be older than the child's latest.
Decision: (1) the owned display projection retries through a busy lock (`TaskRecordLockTimeout`, a typed lock timeout with the old message) for up to 15 s before it faults the turn, and the shared outcome tracker takes an opt-in `terminalWriteRetry` (delays, then the existing persistence-error settlement); V2 passes 0.25, 1, 2, 4 and 8 s, and a retry writes only while the run is still the same handle's, at the same epoch and non-terminal. Senpi passes nothing and behaves as before. (2) and (3) follow Native's `adoptFinishedTurn`: after the host reports the session idle (`session.wait`), the restored run reads the host transcript (`session.context`); a tail that is a finished assistant answer (`stop`, text, no unfinished tool call, no input after it) settles the turn. For a cut-off turn this applies only when the cut is an open run (`retainedTurnCutReason` `open`) and no idle with the child's own background work followed the last observed start; an interrupted, held or undelivered turn keeps the continuation. A retained turn prefers the transcript's later finished answer.
Rejected: retrying the terminal write for Senpi too (Native does not, and its revival settles it); reading the latest run from execution history (2.2.6 gives a plugin none; `session.context` is the public transcript).
Limits: a run that ended waiting on the child's own background work before the restored observer attached looks like a final answer in the transcript, so it settles with that answer; the job's wake run then re-opens the task (`onSelfResumed`, D-037) and reports again. On 2.2.6 the reload case of (2) rarely arises: the shutdown park's interrupt ends a run in flight across an in-process reload (the real-host trace shows the served answer discarded and `session.execution.interrupted`), so that turn is cut off and gets one continuation, an extra model turn. Native's daemon keeps the child running across a client reload; not interrupting a running child at the park is a custody decision left open (pending).

### D-046: one runtime revives a left-behind child; a cancel ends it without reviving it; a park does not wait for a recovered turn (2026-11-18)
Status: accepted.
Context: Residuals of D-037 and D-045 seen on a live coordinator and reproduced on a real OpenCode 2.3.0 host (local evidence `20261118-v2-revival-custody/`). (1) Two OpenCode processes serving the project both ran the startup revival of the same child. A `serve --service` restart does this: the new service replaces the previous one, which shuts down after it. Both staged a guard and asked for approval; the one that lost the child journal claim failed with `Owned unadmitted cleanup incomplete`, posted a "not revived" notice, and kept a revoked guard stage, so every tool call of the child that ran in that process got `Owned child is not executable` and every later revival there was refused (`guard stage cleanup/recovery claim is still retained`). A parent call reaching that process got `Operation task has no original owned membership`. (2) `task_cancel` first revived the child it was cancelling, and a parked or stranded child could not be cancelled at all (`no original owned membership`, capture admitted only a row this runtime released), so the child revived on its own at the next start. (3) A location reload while a restored child's recovered turn waited for the host to report the session idle (D-045) queued the park behind that wait; the run the park would interrupt never ended, so the park never finished and the next generation refused task calls for 30 s at a time.
Decision: (1) The child journal (SQLite, one live owner per row) is the single-owner claim. A revival takes it before any approval, guard stage or host call (`runtime.ts` `claimRevival`, also inside `recoverControlNow` for the send paths). A runtime whose claim another live runtime won leaves the child alone: no refusal, no notice, no guard stage; startup recovery reports it as `elsewhere` and retries that parent every 5 s for five minutes (Native's live-parent window), so the survivor takes the child over once the holder releases it. A parent call that needs such a child is refused with "held by another live runtime serving this project (pid N)". A revival that fails before its guard is bound drops that never-bound stage (`OwnedChildToolGuard.abandon`, reinstating a parked tombstone it renewed), so the child is not refused in that process and the next call retries it. A refused or failed revival keeps D-037's parked state and single notice. (2) `task_cancel` excludes its target from the left-behind restore that precedes it, and takes the custody of a parked, stranded or failed-revival child with the same claim (`admitStoredForCancel`); the shared Native cancel then ends it and closes its session, and the parent gets the cancel result. A cancelled child is terminal, so discovery and restore never revive it. A child another live runtime holds is refused. (3) A park or end aborts a recovered turn's wait for the host to go idle (`owned-handle.ts`); the park's own interrupt ends that run, and the next generation revives the child with Native's continuation.
Rejected: ending a failed revival as `lost` (a revival that fails because a tool is not connected yet at startup is retryable, as Native defers a retryable respawn); forwarding a parent call or a child tool call to the runtime that holds the child (no cross-process tool route exists; the refusal names the holder instead); letting the losing runtime keep a deny stage for the child (it would refuse a child that runs in that process after the holder exits, which is the reported defect).
Limits: a child whose run lands in a process that does not hold it (OpenCode delivers a session's input in the process that receives it) runs without that process's tool guard, exactly as a child that no revival has claimed yet. Two processes can still both run one session at the same time; that is host behavior. A parent call landing in the process that does not hold its child is refused until the holder releases it.

### D-047: the shared skills register through one skill.transform and never replace a host, user, or project skill (2026-11-20)

The 18 shared skills (all except ulw-execute, which its component registers) are staged at build time into dist/v2/native-skills using the Native text (init-deep is the exception: it uses the shared source, because its Native override requires the dag SDK `OMO_DAG_SDK_ROOT` and the Native-only `mass-ulw` skill, which V2 lacks) and the V2 rewrite, then added by one skill.transform. A skill is skipped when the catalog already holds the same id or the same lowercased name, so the host built-in browser skill and any user or project skill win. dist/skills stays the raw V1 mirror. Option omo-shared-skills-enabled (default on) turns it off. Evidence: .omo/evidence/20261120-v2-shared-skills/ (red: review-work unloadable; green: loads).

Known limits, kept as Native text: ulw-research names `mass-ulw` only conditionally (its collection reference is adapted at staging, `adaptResearchCollectionForV2`: the shared MASS paragraph with the background-worker fallback replaces the Native paragraph that mandated reading `mass-ulw`, and the `ask_user_question ... waitForAnswer` wording becomes question-tool wording; the Native team stays alongside); `frontend` references mention `/mass-ulw` as an optional pointer with a parallel-subagent fallback; the Senpi compatibility banner (which wins over inline `team_*` examples) maps `team_*` to the lead team tools and `task_send`, and its `monitor`/`kill_bash` watcher row has no V2 tool. V2 registers `task`, `task_output`, `task_send`, `task_cancel`, `workflow` (the DAG tool) and six lead-team tools (`team_create`, `team_delete`, `task_create`, `task_get`, `task_list`, `task_update`); it registers no `team_status`, `team_list`, `team_send_message`, `monitor` or `kill_bash`, so the banner row saying `team_list`/`team_status` have no equivalent holds on V2.

Round 3: a machine audit (`script/audit-v2-native-skills.ts`, `native-skill-audit.ts`) classifies every Native-only identifier in the staged tree MANDATORY or CONDITIONAL; staging throws on any MANDATORY hit. ulw-plan and ulw-research question calls are rewritten at staging (`adaptQuestionCallsForV2`): V2's `question` has no `required` or wait field, so gate protection rests on the `Approval`/`Authorize` header the question-gates hook already keys on (a dismissed gate yields GATED_NO_ANSWER); refactor and debugging team text uses `task_send`/`task_create`/`task_update` (`adaptTeamToolsForV2`). Adaptation anchors that drift fail the build. Round 4: the same audit validates the ARGUMENTS of every call-shaped example to a V2 task/team/dag/question tool against the real senpi-task schemas (`call-argument-audit.ts`, `tool-call-parser.ts`), separating lead from member context (a member `task_send` takes only `to`, `message`, `summary`; `task_create`/`task_update`/`team_*` are lead-only); unknown or missing arguments are MANDATORY and fail staging. The team adaptation strips `kind` across any whitespace, maps `blockedBy` to `blocked_by`, drops `team_run_id` from member sends and makes member `task_update` lead-owned.

### D-048: the fork keeps its own changelog from the OpenCode 2 host onward (2026-11-25)
Status: accepted (user decision, 2026-11-25).
Context: the fork diverged from upstream (D-018), but `CHANGELOG.md` still held upstream's 8,200-line release history and none of the fork's work; the fork's own notes sat in 98 unreleased fragments next to 10 upstream ones. The shared changelog gate refuses every changelog edit outside a release-state PR, and its first-changelog bootstrap applies only when the base has no changelog, so the fork had no way to start its own history.
Decision: one repository-specific exemption, `script/changelog-baseline.ts`, run by `check-pr-changelog.ts` before the vendored rules. A PR labelled `changelog-baseline` may replace `CHANGELOG.md`, write the stamped `changes.md` logs and delete numeric fragments, and nothing else, only while the base branch's `CHANGELOG.md` lacks the line `<!-- changelog-baseline: v2 -->`; the new file must carry that line and a `## [Unreleased]` heading. Merging it closes the exemption. The baseline PR links upstream's changelog instead of copying it, records the fork point, stamps the fork's fragments into the first v2 section and drops upstream's unreleased fragments. Afterwards an upstream-sync merge that conflicts on `CHANGELOG.md` keeps the fork's file.
Rejected: editing `script/changelog-gate-rules.ts` (vendored byte-identical, `check-gate-sync.ts`); opening a hand-made release-state PR (it would forge the marker only publish.yml writes); a permanent label waiver (it would leave a standing changelog bypass).
Limits: the vendored rules are unchanged, so every other PR keeps today's verdict. Upstream fragments that later arrive through upstream-sync stay under `changes/unreleased/` until a release consumes them.

### D-049: a V2 task's journal rows go with its expunged record (2026-12-02)
Status: accepted.
Context: the V2 native task runtime keeps per-task rows in its own SQLite journals beside the senpi-task record store in `.omo/tasks/opencode-v2/<sha256(parent)>/`: custody (`owned-children.sqlite`, keys `<taskId>:<epoch>`), observations (`owned-observations.sqlite`, the same keys and their `:turn:` keys), release receipts (`owned-releases.sqlite`) and completion intents (`owned-completions.sqlite`). Native's TTL sweep (`senpi-task` `lifecycle/ttl.ts`, two-phase `tombstoneIfExpired` then `completeExpunge`) deletes the record, its children directory, spill and event log, but nothing deleted the V2 rows, and custody and observations had no delete path. A live parent showed 7 records against 29 custody rows (22 of expunged tasks) and a 42 MB observation file whose rows were 78% expunged tasks.
Decision: a task's V2 journal rows are deleted once its record is gone for good, in V2 only (`native-task/task-journal-retention.ts`); senpi-task is unchanged. The runtime hands the task paths one store that runs a retention pass after each successful `completeExpunge` (and `remove`), coalesced and joined before the journals close. The scheduler's last "run again" check and its release happen in one synchronous step, so a removal that lands at any point of a running pass, including after its last check, gets a pass of its own; the first build lost the second of two expunges in one sweep (gate review r3, G1). Each TTL sweep start (`listExpunging`) also runs a pass when none ran for ten minutes, so a lost trigger heals without a restart. The runtime also runs one pass at startup, which also reclaims rows earlier builds or a crash between the expunge and the pass left behind and compacts (`VACUUM`) an observation file that is mostly free pages. A task is gone only when neither `tasks/<id>.json` nor its `.expunging` tombstone exists (read record, tombstone, record, so one rename cannot hide it). A record is written before any journal row of its task, so a task still being created has a record, and a committed tombstone keeps every row until phase 2 deleted it. Task ids are only monotonic per process, so a later task can reuse an expunged id (gate review r2, B2). A pass therefore lists every journal once before any record check, and each delete is bound to the exact row it listed: the observation binding's key and token, the receipt's exact body, the settled intent's id and source tasks. Each delete rechecks the record (and this runtime's live control) inside its own write transaction. A row written for a reused id after the listing, or while that id has a record again, is never touched; an old settled intent of a reused id waits until the reused task is gone too. A gone task keeps all its rows while this runtime has a live control for it or a completion intent naming it still owes its delivery. Tree membership (`accepted`), cancel admissions and "held by another runtime" marks are not holds: they outlive the task, so the first build kept every task this runtime started forever (gate review G1); the in-memory marks of a removed record are dropped with it, and foreign custody is the journal's own veto. Custody is all or nothing per task: every run's row must be readable and owned by this journal or by an owner that released it or is proven dead; the rows are rechecked unchanged inside one write transaction and dropped together, or none is (gate review C1). Each dropped custody row leaves its child session id and locator generation in a new `expunged_sessions` table in the same transaction, and both readers read `children` and `expunged_sessions` in one read transaction (one snapshot, gate review r2, B1), so a concurrent move never makes an owned child look absent or lowers its floor. Thus the host-subagent root fence (D-032, `readStoredChildSessionIDs`) still refuses an expunged OmO child as a root and the reload generation floor (`readStoredLocatorGenerationFloor`) never goes down. Observation bindings and records, the release receipt and every settled intent (accepted or definitively failed with complete bookkeeping) whose sources are all gone follow.
Rejected: a senpi-task expunge hook (Native has no such journals, and the store seam is enough); deleting rows before `completeExpunge` (a tombstone that a failed close restores would come back without its custody); deleting the whole custody row with no claim left behind (it would let an expunged child session become a host-subagent root and lower the generation floor); a schema version bump for `expunged_sessions` (an older build would refuse the whole journal instead of ignoring one additive table).
Limits: `expunged_sessions` keeps one small row per expunged child session for as long as the parent's state directory exists; an older build opened on the same journal does not read it. Released owner rows (`owners`, one per runtime open) are not pruned. A corrupt custody row is kept for inspection, so its task's other rows stay too.

### D-050: on OpenCode 2 a project's file cannot lift a limit of the user's (2027-01-01)
Status: accepted.
Context: upstream #18145 keeps the user layer's limits over a project's file in the shared loader. The V2 snapshot (`v2/config/runtime.ts`) merged the raw layers again to keep the open `[opencode]` fields, so that result was bypassed. Upstream does not know `agents.<id>.permissions`, which V2 alone has and which a project replaced whole, and compares tool names as written, while V2 maps `bash` to `shell` and `task`, `agent` and `call_omo_agent` to `subagent` with the last rule winning.
Decision: every reader that merges layers and reads limits goes through `resolveLimitedOmoConfigView` in `omo-config-core`. It counts all names of one tool as the same tool, keeps the user's `permissions` rules and lets through only added rules that are no looser, and treats a user's `tools` list as a list a project cannot extend. `disabled_agents` and `disabled_skills` are the union of both files. A project's invalid agent entry falls back to the user's own entry. Diagnostics that carry a `reason` only tell the person what was ignored: they do not make the computer settings invalid. A relative `computer.engine_path` resolves against the home folder.
Rejected: filtering inside the V2 snapshot only (OpenCode 1 and Native would keep the same ways around).
Limits: a pattern in a project's file (`"*"`, `"ba?h"`) is ignored beside any user limit unless it is at least as strict, even where it would do no harm. Every number or switch a project may tighten and not lift is one row of the table in `loader/user-caps.ts`; only a value the user wrote is a ceiling. An earlier version left concurrency, depth and `telemetry` to the project; a review showed that this lifts limits.
