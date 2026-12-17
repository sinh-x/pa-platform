# Runtime session-wrapper architecture (generic, multi-runtime)

Ticket: PAP-405 · Status: **design draft** (no source implemented yet) ·
Branch: `feature/PAP-405-cpa-restore`

## 0. Purpose

PA wraps an external coding-agent runtime session. When this draft was written, Pi (PPA) was the only one. PA now also runs Claude Code (CPA) and, for tracked sessions only, Codex (CXPA).
"Wrapping" means PA admits it, sets it up from team/mode config, places it in an
admitted repository or treehouse worktree, observes it, records its session log,
and registers it in the PA registry. This document defines that wrapper
**generically**:

1. **The stages** every wrapped session goes through, and which pa-core owner decides each one (§1).
2. **A runtime capability contract**: what PA needs from *any* runtime, with the allowed fallback tiers when a runtime cannot provide it natively (§2).
3. **The adapter contracts and placement rules**: where generic code lives, and where runtime-specific workarounds are allowed to live (§3).
4. **The generic behaviour of each stage**: setup, workspace, envelope, launch, observe, finalize, session log, registry (§4–§9).
5. **Runtime profiles.** For each runtime: how it meets every capability, its limitations, and the workaround and its code location. Pi is the reference profile (§10.1) and Claude Code / CPA is the second (§10.2). A future runtime adds a profile and implements nothing generic.

Global non-goals: **resume** is not part of the generic contract (§9). The Agent
API stays closed to execution (PAP-398). Nothing here changes Pi's existing
behaviour.

---

## 1. The generic model: seven stages

```mermaid
flowchart LR
  A[1 Admit] --> S[2 Setup<br/>team/mode → primer + runtime inputs]
  S --> W[3 Workspace<br/>repo · treehouse · lease · slot]
  W --> E[4 Envelope<br/>deploy dir]
  E --> L[5 Launch<br/>adapter.spawn]
  L --> O[6 Observe<br/>bridge: tools · gates · activity]
  O --> F[7 Finalize<br/>completion · registry · session log · release]
```

| # | Stage | Decided by (runtime-neutral, pa-core) | Runtime adapter's only job |
|---|-------|---------------------------------------|----------------------------|
| 1 | Admit | Request validation, `assertSupportedRuntime`, mode selection, ticket rules, bulletins, **capability-profile admission** (§2.3) | Declare its profile |
| 2 | Setup | `loadTeamConfig`, `resolveDeployMode`, `resolveRuntimeConfig`, `generatePrimer`, mode-capability resources, skill resolution | Translate setup into runtime launch inputs |
| 3 | Workspace | `resolveExecutionPlan`, repository admission, mutation lease, ticket slot, treehouse lease | Use `plan.repositoryCwd`; suppress the runtime's own workspace features |
| 4 | Envelope | `ensureDeployDir`, `getDeployPaths`, `writePrimerFile`, PA env vars | Write runtime-specific config files *inside* the envelope |
| 5 | Launch | `emitStartedEvent`, `emitPidEvent`, launch lifecycle | `spawn()` the process |
| 6 | Observe | Activity schema, safety policy, capability policy, pa-core services behind PA tools | Bridge PA tools and gates into the runtime's extension mechanism |
| 7 | Finalize | Completion sidecar validation, terminal status rules, exactly-once registry write, lease/slot/treehouse release, fallback session log | Report the exit code, transcript and runtime facts |

**Invariant:** a runtime package *translates* pa-core decisions into launch
inputs and *reports* runtime facts back. It never re-decides admission,
workspace, mode, capability or terminal status. Every workaround respects
this: it may emulate a missing *mechanism*, but never move a *decision* out of
pa-core.

---

## 2. Runtime capability contract

### 2.1 Capabilities

Each capability has an id. Admission, profiles (§10) and mode policies refer to these ids.

| Id | Capability | What PA needs it for | Required? |
|----|-----------|----------------------|-----------|
| **RC-ID** | Session identity known before launch | Correlate registry, activity and transcript, even for a foreground TUI | Required |
| **RC-PRIMER** | Instruction injection | Deliver the generated primer reliably, not as an optional "please read" | Required |
| **RC-TOOLS** | Custom tool registration | PA tools (`pa_ticket`, `pa_handoff`, `pa_registry`, …) backed by pa-core services | Required |
| **RC-GATE** | Pre-execution tool interception (allow/deny/ask) | Safety policy, workspace containment, git restrictions, capability policy | Required |
| **RC-TOOLSET** | Control the active tool set | Mode capability policy; per-phase tool activation | Required at launch; dynamic is optional |
| **RC-LIFE** | Session lifecycle events (start/end) | Activity markers, bulletin injection, transcript capture | Required |
| **RC-OBS** | Observation of prompts, tool results and sub-agents | `activity.jsonl`, dashboards, `ppa status` | Required (tool results); optional (others) |
| **RC-TRANSCRIPT** | Access to the conversation record | Audit, fallback session log | Required |
| **RC-COMPLETE** | Agent → wrapper completion staging | Status, summary, rating, session-log path before exit | Required (through RC-TOOLS) |
| **RC-ISOLATE** | Isolation from the operator's personal runtime config | Reproducible, policy-bound deployments | Required (or a declared, audited exception) |
| **RC-SKILLS** | Load *only* the selected skills/procedures | Mode-bound, hash-bound resources | Required |
| **RC-AGENTS** | Team roster / sub-agents | Multi-agent teams (`team.agents`) | Optional; the fallback is the primer roster |
| **RC-MODEL** | Provider/model selection | `resolveRuntimeConfig` result | Required |
| **RC-WORKSPACE** | Start in a given cwd and stay inside it; no self-managed worktrees | Repository / treehouse authority | Required |
| **RC-PROC** | Process control: PID, signal forwarding, exit code | Registry `pid`, cancellation, terminal status | Required |
| **RC-UI** | Operator UI: overlays, shortcuts, select prompts, status line | `pa-context`, `pa-git-context`, `question`, approvals | Optional |
| **RC-HEADLESS** | Non-interactive / background execution with a structured stream | Background deployments, builder children | Optional |
| **RC-RESUME** | Reopen an earlier session | n/a: not part of the generic contract (§9) | Never required |

### 2.2 Support tiers

A runtime profile declares one tier per capability:

| Tier | Meaning | Allowed? |
|------|---------|----------|
| `native` | The runtime provides the mechanism directly | Yes |
| `emulated` | PA provides it through a documented workaround in the runtime package or bridge (§3.3) | Yes, if the workaround is listed in the profile with its code location and residual risk |
| `degraded` | Only part of it works; the gap is visible to the operator | Only for optional capabilities, or with an explicit mode opt-in |
| `unsupported` | Not available | Only for optional capabilities; modes that require it are rejected at admission |

### 2.3 Capability-profile admission

- Every runtime package exports a static `RuntimeProfile` (§3.1).
- A mode's capability policy declares the capabilities it **requires**. Example: a document mode requires `RC-UI:select`; a builder child requires `RC-HEADLESS`.
- Admission (stage 1) rejects the mode/runtime pair *before* any envelope, lease or event exists if a required capability is `unsupported`, or `degraded` without opt-in. It uses the bounded five-field blocker ("Deployment not started: the selected runtime does not support <capability> required by mode <id>").
- The profile is recorded in the `started` event note (for example `runtime-profile: claudecode/v1`) so history shows which workarounds were active.

---

## 3. Contracts and code placement

### 3.1 Interfaces

```ts
// pa-core runtime-api/types.ts (existing, kept)
export interface RuntimeAdapter {
  readonly name: RuntimeName;
  readonly defaultModel: string;
  readonly sessionFileName: string;          // correlation only
  spawn(opts: SpawnOpts): Promise<SpawnResult> | SpawnResult;
  resume(opts: ResumeOpts): ...;             // may throw "not supported" (§9)
  extractActivity(deployDir: string): ...;
  installHooks(targetDir: string, config: HookConfig): ...;
  describeTools(): ToolReference;
  allocateSessionId?(): string;              // RC-ID
}

// new
export type CapabilityTier = "native" | "emulated" | "degraded" | "unsupported";
export interface RuntimeProfile {
  runtime: RuntimeName;
  version: string;                           // e.g. "claudecode/v1"
  capabilities: Record<CapabilityId, { tier: CapabilityTier; via: string; note?: string }>;
  supportedModes?: (mode: DeployMode, team: TeamConfig) => boolean; // extra narrowing
}

export interface RuntimeBridge {
  /** Materialize the in-session extension (PA tools, gates, observers) for one deployment. */
  prepare(input: BridgeInput): { args: string[]; env: Record<string, string>; files: string[] };
}
```

### 3.2 Where code lives

| Layer | Package | Contains | Must not contain |
|-------|---------|----------|------------------|
| Decisions | `pa-core` | Admission, plan, primer, workspace (treehouse, lease, slot), registry, finalize, completion validation, safety/capability **policy evaluation**, session-log fallback generator, activity schema | Runtime argv, runtime config formats |
| Tool handlers | `pa-core` (or a new `session-host` package if the dependency direction requires it) | Runtime-neutral `pa_*` handlers: input schema + pa-core call + bounded result | Runtime SDK types |
| Context collectors | Same as tool handlers | `context-state`, `git-context-state` (currently in `pi-pa`) | UI rendering |
| Runtime package | `pi-pa`, `claudecode-pa`, … | `RuntimeProfile`, `RuntimeAdapter`, `RuntimeBridge`, CLI entry (`ppa`, `cpa`), **all workarounds for that runtime** | Policy decisions or duplicated pa-core logic |
| Bridge assets | Inside the runtime package (`src/bridge/`), materialized into the envelope at launch | Runtime-specific adapters of the neutral tool handlers, gate shim, observers, UI | Policy constants (they are imported from pa-core) |

### 3.3 Rules for workarounds

1. A workaround lives **in the runtime package of the runtime that needs it**, under `src/workarounds/<capability-id>.ts`. Exception: a pure bridge asset (for example a hook script) lives under `src/bridge/`. Either way it is listed in that runtime's profile table (§10).
2. It may emulate a mechanism (for example "deny a tool inside the handler because the runtime cannot hide it"). It may not change a decision (which tools the mode allows is still pa-core's capability policy).
3. It is fail-closed for safety capabilities (`RC-GATE`, `RC-WORKSPACE`, `RC-TOOLSET`) and fail-open for observation (`RC-OBS`, `RC-UI`).
4. It records its residual risk in the profile `note`, and has a test that proves the emulated behaviour against a fake runtime binary.
5. When the runtime later gains the native mechanism, the profile tier flips to `native` and the workaround is deleted. The tier changes in one place.

### 3.4 Owners to hoist out of `pi-pa` before a second runtime exists

| Today (pi-pa) | Move to | Reason |
|---|---|---|
| `src/treehouse.ts` | pa-core `deploy/treehouse.ts` | Stage 3 is generic |
| Ticket-worktree selection and evidence checks (`deploy.ts`, approx. lines 331–490) | pa-core `deploy/ticket-worktree.ts` | Stage 3 |
| Terminal / staged-completion writer (`deploy.ts`, approx. lines 1212–1290) | pa-core `deploy/finalize.ts` | Stage 7 must be identical across runtimes |
| `PiForegroundCompletion` / `pi-foreground-completion.json` (pa-core registry) | `RuntimeForegroundCompletion` / `runtime-completion.json`; keep reading the Pi name for history | Generic sidecar |
| `beginPiLaunchLifecycle` | `beginRuntimeLaunchLifecycle(runtime)` | Stage 5 |
| `pa_*` tool handler bodies in `pi-extension/*-tool.ts` | Neutral handlers (§3.2) with a thin Pi adapter left in place | `RC-TOOLS` for any runtime |
| `context-state.ts`, `git-context-state.ts` | Neutral collectors | `RC-UI` for any runtime |

This is a pure refactor, verified by unchanged Pi tests, and it lands first.

---

## 4. Stage 2: team and mode setup (generic)

Every runtime receives the **same** pa-core outputs. The runtime profile only
decides *how* they are delivered.

| PA config | Generic output (pa-core) | Delivered via capability |
|---|---|---|
| `team.objective`, `mode.objective`, `--objective`, `team.context`, `global_docs`, `mode.project_guides`, `team.variables` | Primer from `generatePrimer({ runtime, ... })` with template vars and the `<deployment-context>` block | `RC-PRIMER` |
| `team.agents[]`, `mode.agents`, `mode.solo` | Agent roster (in the primer) | `RC-AGENTS` (native sub-agents) or primer-only |
| `mode.skills`, agent `skill:`, `skills/global`, hash-bound mode resources | Resolved skill set (paths + hashes) | `RC-SKILLS` |
| `mode.model` / `mode.provider` / `--model` / `--provider` / `team.model` | `EffectiveRuntimeConfig` | `RC-MODEL`; the profile declares the accepted provider namespaces |
| `mode.capability_policy` | Allowed tools / effects per phase | `RC-TOOLSET` + `RC-GATE` |
| `mode.mode_type`, `document_profile`, workflow pins, `repo-setup` | Required capabilities (§2.3) | Admission |
| `mode.require_ticket` | Ticket rule | Admission |

---

## 5. Stage 3: repository, treehouse and worktree (generic)

pa-core produces the `ExecutionPlan`. No runtime package computes a path.

| Request | pa-core outcome | Session cwd |
|---|---|---|
| Ordinary (no repo/ticket) | Plan without mutation authority | `plan.repositoryCwd` |
| `--repo R` | Repository admission + mutation lease (slot `orchestrator` or `implement`) | Canonical root |
| `--ticket T --ticket-worktree` | Treehouse `selectExisting` → linked worktree. Lease evidence, physical Git identity and ticket-linked branch are verified; no ticket slot is acquired. | `lease.path` |
| Prepared builder admission | Prepared receipt consumption | Prepared worktree |
| Background builder / dirty borrow | Requires `RC-HEADLESS`, so admission-gated per profile | Per plan |

Generic obligations, each mapped to a capability a runtime profile must satisfy:

- **Start in the plan cwd** (`RC-WORKSPACE`).
- **Contain file and shell effects** to `worktreeRoot` / `repoRoot` / the cwd, using pa-core path-admission rules (`RC-GATE`).
- **No self-managed worktrees or branch moves.** The runtime's own worktree or branch features are disabled or denied, and branch/handoff changes go through PA tools (`RC-TOOLSET` + `RC-GATE`).
- Registry fields recorded identically: `repo`, `repo_root`, `worktree_root`, `repository_slot`, `treehouse_path`, `treehouse_lease_id`, `treehouse_lease_holder`, `branch_state`, `branch_base_sha`, `branch_head_sha`, `ticket_slot_id`.
- **Release** (lease, ticket slot, treehouse binding, linked-branch refresh) happens in stage 7, after the terminal event is durable.

---

## 6. Stage 4: the envelope (generic layout)

```
deployments/d-xxxxxx/
  primer.md                      # generic
  activity.jsonl                 # generic schema; written by the bridge observers
  session-id-<runtime>.txt       # RC-ID correlation only (never resume authority)
  runtime-completion.json        # RC-COMPLETE sidecar (16 KiB, atomic, 0600)
  transcript.<runtime>.jsonl     # RC-TRANSCRIPT copy/stream
  <runtime>.log                  # wrapper diagnostics
  <runtime>/                     # runtime-specific config generated by the bridge
  artifacts/
sessions/d-xxxxxx-session.md     # session log (§8)
```

Rules: the envelope is the **only** place runtime config is written. Never write
to the operator's home runtime config. Use `0700` dirs and `0600` files, and put
no credentials in envelope files.

---

## 7. Stages 5–6: launch and observe (generic)

- `emitStartedEvent` happens **before** spawn, with `runtime`, `binary`, the profile version, setup and workspace fields. `emitPidEvent` happens as soon as the PID is known (`RC-PROC`).
- The wrapper forwards `SIGINT` / `SIGTERM` to the child and never kills because of wall-clock time (`docs/deployment-lifetime.md`).
- PA env vars (`PA_DEPLOYMENT_ID`, `PA_DEPLOYMENT_DIR`, `PA_ACTIVITY_LOG`, `PA_TEAM`, `PA_MODE`, `PA_TICKET_ID`, `PA_REPO`, `PA_PROVIDER`, `PA_MODEL`, …) are how the bridge finds the envelope. The bridge re-validates them against the registry `started` event before serving any PA tool (session binding).
- Activity event kinds: `session_start`, `user_prompt`, `tool_call`, `tool_result`, `tool_denied`, `agent_stop`, `compaction`, `session_end`. Every runtime maps its events onto these kinds; unmappable events are dropped, not invented.

---

## 8. Stage 7: finalize, session log, registry (generic)

### 8.1 Registry sequence

| When | Event |
|---|---|
| Before spawn | `started` (incl. `runtime`, `binary`, `note: runtime-profile/<v>`, setup, workspace, `invocation_channel: "cli"`) |
| PID known | `pid` |
| Ticket association | `ticket-associated` |
| Exit | `completed` (`success` / `partial` / `failed`, summary, rating, `log_file`, `exit_code`) or `crashed` |

The terminal event is written exactly once through
`reconcileTerminalRegistryEvent` / `ensureTerminalRegistryMarker`. If the wrapper
dies, stale-deployment reconciliation (PAP-395 / PAP-401 direction) closes the
record from `pid` plus the envelope.

| Completion sidecar | Exit | Terminal |
|---|---|---|
| `success` | 0 | `completed success` |
| `partial` / `failed` | any | as staged |
| absent | 0 | `completed partial` ("exited without a staged completion payload") |
| absent | ≠0 / signal | `crashed` |

### 8.2 Three logs

1. **`activity.jsonl`**: machine events (§7), from the bridge observers.
2. **Transcript**: the raw conversation record (`RC-TRANSCRIPT`), for audit and the fallback summary. It is never copied verbatim into the registry.
3. **Session log** (`sessions/<id>-session.md`, `pa-session-log` standard):
   - **Primary:** the agent writes it, then calls `pa_registry complete` (status, summary, rating, log path). The neutral handler validates the path and writes the sidecar.
   - **Fallback (pa-core, deterministic, no model call):** generated from `activity.jsonl` and the transcript tail when no completion was staged. Marked `fallback: true`. It never overwrites an agent-written log.

---

## 9. Resume policy (generic)

`RC-RESUME` is not part of the generic contract. A runtime may declare it
`unsupported`, in which case `adapter.resume()` throws a bounded "Session not
resumed" blocker, `--resume` is rejected at argument parsing, and the session id
file stays correlation-only. A session the operator reopens with the runtime's
own tools is **outside PA**: no envelope, gates, registry events or lease. Pi
keeps its existing, separately governed resume path; nothing here changes it.

---

## 10. Runtime profiles

The implemented profile data lives in `packages/pa-core/src/deploy/runtime-profile.ts`.
`cpa profile` displays the same Claude Code entries used for admission.

PAPC can declare `session_kind: general` on an interactive, ticket-optional
mode with no document profile or capability policy. An explicit
`session_kind: managed` keeps ordinary admission. An omitted declaration defaults
to managed except for the legacy undeclared Rogue-One mapping. The mode may list
`requires: [RC-ID, RC-PRIMER]` (for example). Unknown kinds and capability IDs
are configuration errors. Only `native` and `emulated` entries satisfy a requirement;
`degraded` and `unsupported` refuse before deployment allocation. Capability fit
is necessary but does not grant a route, tool or effect. In particular, Pi's
`RC-HEADLESS` does not enable a background general session, and Pi resume is
separately governed outside this requirement check.

The general launch plan carries the existing `rogue_one` flag and exports
`PA_ROGUE_ONE`; those stored names do not select a team. Pi resume checks the
original native flag and retained configuration, not the live PAPC declaration.
CPA accepts fresh foreground general launches, not resume or a Pi-style
configuration snapshot. The configuration supplies guide paths on both runtimes.

### 10.1 Pi / PPA (reference profile)

| Cap | Tier | Mechanism | Limitation → workaround (location) |
|-----|------|-----------|-------------------------------------|
| RC-ID | native | `--session-id <id>` allocated by PPA | — |
| RC-PRIMER | native | Primer file at launch (selected host) | — |
| RC-TOOLS | native | `pi.registerTool` in the trusted `pi-pa` extension (exactly one `--extension`) | — |
| RC-GATE | native | `pi.on("tool_call")`, `pi.on("user_bash")` | — |
| RC-TOOLSET | native (dynamic) | `pi.setActiveTools`, plus a re-registered `bash` tool | — |
| RC-LIFE | native | `session_start`, `session_shutdown`, `session_tree` | — |
| RC-OBS | native | Extension events + `pi-output.jsonl` (json mode) | — |
| RC-TRANSCRIPT | native | Pi session file / `pi-output.jsonl` | — |
| RC-COMPLETE | native | `pa_registry` → `pi-foreground-completion.json` | — |
| RC-ISOLATE | **degraded** | `--no-skills`; protected review uses `--no-extensions` | Ordinary deployments keep user extension discovery, and user extensions run as trusted code → declared exception, documented in `docs/pi-pa.md` "Managed Deployments" |
| RC-SKILLS | native | `--no-skills` + explicit `--skill` | — |
| RC-AGENTS | **emulated** | No native team roster | PA delegation: builder-manager delegation, herdr peers (`pi-pa/src/builder-manager-*.ts`, `pi-extension/herdr-*.ts`) |
| RC-MODEL | native | `--provider`, `--model` (multi-provider) | — |
| RC-WORKSPACE | native + gate | Spawn `cwd = plan.repositoryCwd`; `tool_call` containment | — |
| RC-PROC | native + workaround | Child PID, `beforeRuntimeStart` inert exec gate | Admission must finish before any runtime code runs → the inert exec gate in `pi-pa/src/adapter.ts` |
| RC-UI | native | `ctx.ui` overlays/widgets/select, `registerShortcut` (`pa-context`, `pa-git-context` `alt+g`) | Non-TUI modes: `question` returns `ui_unavailable` |
| RC-HEADLESS | native | `--print --mode json`, background runner | — |
| RC-RESUME | separately governed | Selected-host resume checks | Not part of this contract |

Other Pi-specific workarounds already in place: a pinned, qualified Pi host
(`pi-pa/runtime/selected-*`) because upstream Pi builds are not trusted by
default. Background terminal reconciliation (PAP-238, PAP-391).

### 10.2 Claude Code / CPA (`claudecode/v2`)

| Cap | Tier | Mechanism | Limitation → workaround (location) |
|-----|------|-----------|-------------------------------------|
| RC-ID | native | `--session-id <uuid>` from `allocateSessionId()` | The retired CPA could not capture the id from a foreground TUI → fixed by pre-allocation |
| RC-PRIMER | native | `--append-system-prompt-file <envelope>/primer.md` | Keeps Claude's default system prompt; kickoff prompt as argv |
| RC-TOOLS | **degraded** | Shared PA commands via `cpa` in the shell | No in-session PA tools (MCP is not implemented) |
| RC-GATE | **degraded** | `PreToolUse` checks worktree changes and the session ID (`claudecode-pa/src/bridge/hook.ts`) | No general PA command or file-path policy (PAP-414) |
| RC-TOOLSET | **emulated** | `--tools` allowlist and permissions at launch | Cannot change tools mid-session |
| RC-LIFE | native | `SessionStart`, `SessionEnd` hooks | `SessionEnd` on signal is unverified; the wrapper copies the transcript after exit |
| RC-OBS | native | `UserPromptSubmit`, `PostToolUse`, `Stop` hooks | Activity goes to `activity.jsonl` |
| RC-TRANSCRIPT | native | `transcript_path` in hook input (`~/.claude/projects/<slug>/<uuid>.jsonl`) | Lives outside the envelope → copied to `transcript.claudecode.jsonl` at `SessionEnd` / exit |
| RC-COMPLETE | **emulated** | `cpa registry complete` stages completion | No in-session `pa_registry` tool |
| RC-ISOLATE | native | `--restricted`, `--settings`, `--strict-mcp-config`, `--plugin-dir` | Claude Code's bundled skills remain available |
| RC-SKILLS | native | Selected skills copied into the envelope plugin `skills/` | Listed as `pa:<skill>` |
| RC-AGENTS | **degraded** | Primer roster only | No agent materialization |
| RC-MODEL | **degraded** | `--model` | Anthropic only; Pi's non-Anthropic provider/model pair is not used for CPA |
| RC-WORKSPACE | **degraded** | Planned cwd, Claude Code restrictions, and worktree denials | No general PA shell or file-path containment |
| RC-PROC | native | `spawn` with `stdio: inherit`, PID, signal forwarding | No pre-runtime exec gate like Pi's → all admission completes before `spawn()`; acceptable because nothing runs before it |
| RC-UI | **emulated** | Shared context reader via the Claude status line and `/pa:context` | No Pi overlay controls |
| RC-TICKET-WORKTREE | **emulated** | Shared Treehouse selection and CPA sandbox settings | Selects existing checkouts only; no checkout custody |
| RC-HEADLESS | unsupported | — | Foreground only; builder children stay Pi-only |
| RC-RESUME | unsupported | — | `resume()` throws; `cpa deploy --resume` rejected (§9) |

CPA admits ordinary interactive and general foreground modes with a compatible
capability list. It rejects work and workflow-profile modes,
background launch, force and resume. General launch skips the ordinary checkout
vacancy test but still authenticates repository identity and takes no custody.
Other native admission boundaries continue to apply. PAP-406's bare Builder is a separate
route: its `BB-*` capabilities are shown by `cpa profile`, but are not general `requires`
IDs. Declaring a general mode cannot replace the `builder/implement` or `builder/manager`
admission checks or confer their privileges.

#### CPA launch (illustrative)

```sh
claude --session-id <uuid> \
  --setting-sources <isolation value> --settings <env>/claudecode/settings.json \
  --plugin-dir <env>/claudecode/plugin \
  --mcp-config <env>/claudecode/mcp.json --strict-mcp-config \
  [--agents <env>/claudecode/agents.json] \
  --append-system-prompt-file <env>/primer.md \
  --model <resolved> --permission-mode <from capability policy> --tools <allowed built-ins> \
  "<kickoff prompt>"
```

#### Lessons from the retired CPA (PAP-051…054, removed in PAP-244)

| Old behaviour | Problem | Now |
|---|---|---|
| Merged hooks into `~/.claude/settings.json` | Global mutation; leaked into non-PA sessions | Envelope-only config (RC-ISOLATE) |
| `--permission-mode auto` everywhere | Ignored the capability policy | Derived from policy (RC-TOOLSET) |
| No session id in foreground | Lost correlation | Pre-allocated `--session-id` (RC-ID) |
| Primer via "read this file" prompt | Could be skipped | `--append-system-prompt-file` (RC-PRIMER) |
| Silently ignored a non-anthropic provider | Hid config errors | Admission blocker (RC-MODEL) |
| Own JSONL writer racing the hook | Duplicate events | Hooks are the single activity writer (RC-OBS) |

### 10.3 Adding another runtime

1. Write its profile table (every capability, tier, mechanism, limitation → workaround and location).
2. Implement `RuntimeAdapter`, `RuntimeBridge` and the workarounds in its own package.
3. Add it to `RuntimeName` and remove it from `RETIRED_RUNTIMES` if listed. Retirement tests keep rejecting it for the API and for resume unless its profile says otherwise.
4. Nothing in stages 1–7 changes. If something must change, the generic contract is missing a capability: add it to §2.1 first.

---

## 11. Phased plan (PAP-405)

The authoritative plan, requirements, acceptance criteria and validation matrix
are in the PAP-405 analysis package:
[plans/2026-12-09-PAP-405-cpa-runtime-restore/plan.md](../plans/2026-12-09-PAP-405-cpa-runtime-restore/plan.md)
(machine content: `analysis-content.json`). Phase outline: P1 hoist neutral owners,
P2 runtime profiles and admission, P3 neutral tool handlers, P4 verify Claude Code
capabilities, P5 CPA core, P6 CPA bridge and workarounds, P7 workspace and context
views, P8 packaging, docs and PAPC alignment, P9 installed verification and UAT.

## 12. Open questions / to verify (Claude Code 2.1.337)

- The `--setting-sources` value for full isolation; whether repository `CLAUDE.md` / `AGENTS.md` should still load.
- `SessionEnd` firing on `SIGINT` / `SIGTERM` / `/exit`.
- Hook input fields (`session_id`, `transcript_path`, `cwd`, `reason`) and `additionalContext` support per event.
- Whether `EnterWorktree` / `--worktree` can be fully disabled.
- MCP elicitation support (RC-UI select).
- Plugin skill namespacing (RC-SKILLS).
- Whether the RC-ISOLATE degradation for Pi should be tightened now that a profile makes it visible (a separate ticket, not PAP-405).
