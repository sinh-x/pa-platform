# PAP-405 — Restore CPA (Claude Code) as an active PA deployment runtime

Analysis package content for **PAP-405** (repository `pa-platform`). PAPC format: `pa-analysis-package/v2` content.
Content SHA-256 (PAPC `analysisContentSha256`): `65447eff3934c8fe3b62d90147031607d8e6fb440d5b44ca2c4e92964f58b6de` · revision 1 · decision: **pending (awaiting Sinh)**.
Architecture: [docs/runtime-session-wrapper-architecture.md](../../docs/runtime-session-wrapper-architecture.md) · HTML report: [report](reports/pap-405-analyst-cpa-runtime-restore.html) · Machine content: [analysis-content.json](analysis-content.json)

## Objective

Restore Claude Code (CPA, binary `cpa`) as a second active PA deployment runtime alongside Pi/PPA, built on a runtime-generic session-wrapper architecture. Each runtime declares a capability profile, and runtime-specific limitations are met by documented, located workarounds. Foreground sessions only, no resume. Sessions are set up from PAPC team/mode config, placed in admitted repository/treehouse worktrees, observed, session-logged and registered in the PA registry exactly like Pi sessions.

## 1. Understand

Sinh asked (2026-12-09, this session) to review and restore CPA for pa-platform; to wrap Claude Code sessions like Pi sessions without resume; to track the session log and register it in PA; to support team/mode primer and setup and treehouse/worktree setup; and to make the architecture generic, identifying for each runtime where its limitations need a workaround and where that workaround lives. Current state: CPA was retired in PAP-244 (#153, 2026-10-22) and OPA in PAP-398 (2026-12-08), leaving Pi as the only admitted runtime. pa-core rejects claudecode/cpa through RETIRED_RUNTIMES and assertSupportedRuntime across 7 source files. Users affected: Sinh as operator (wants Claude Code sessions under PA governance), and PA agents/teams (need the same tools, gates and logging regardless of runtime). Success is observable when `cpa deploy <team> --mode <m> [--ticket T --ticket-worktree]` produces a registry record (started/pid/completed) with runtime=claudecode, an activity.jsonl, a transcript copy and a session log, inside the admitted cwd, while every Pi behaviour and test stays unchanged. Constraint: this reverses part of PAP-398's Pi-only decision, so the reversal is scoped to CLI foreground only; Agent API execution and resume stay closed.

## 2. Explore

Inspected at pa-platform develop d4920cbab654d60b4eb2c361b0c0254a2c852393 (clean). (1) Retirement: commit 13ded00 (PAP-244) removed packages/claudecode-pa (adapter 489 lines, deploy 280, hooks plugin 283, tests 1142) and completions/cpa.fish; commit 5e051b7 (PAP-398) removed opencode-pa and runtime-host and narrowed RuntimeName to "pi". (2) Admission: packages/pa-core/src/deploy/runtime-config.ts holds RETIRED_RUNTIMES={opencode,claudecode,droid,opa,cpa,dpa}, assertSupportedRuntime and assertPiResumeRuntime; other gates are in config.ts, deploy/events.ts, deploy/plan.ts, deploy/repository-admission.ts, primer/index.ts and pi-pa/src/session-owner.ts. packages/pa-core/src/__tests__/runtime-retirement.test.ts asserts that claudecode is rejected before any events or effects. (3) Contracts kept: RuntimeAdapter (runtime-api/types.ts:89) and CoreExecutionHooks (deploy/control.ts:118). (4) Pi-owned but runtime-neutral logic: pi-pa/src/treehouse.ts (TreehouseClient, 301 lines), ticket-worktree selection (pi-pa/src/deploy.ts ~331-490), terminal/staged-completion writer (deploy.ts ~1212-1290), pi-foreground-completion sidecar (pa-core registry/index.ts:20-80), 17 pa_* tool modules in pi-pa/src/pi-extension, context collectors (context-state.ts, git-context-state.ts). (5) The Pi extension uses registerTool, on(tool_call|user_bash|session_start|session_shutdown|session_tree), setActiveTools, registerCommand/registerShortcut and ctx.ui overlays (pa-context, pa-git-context alt+g). (6) Installed Claude Code 2.1.337 `claude --help` lists --session-id, --settings, --setting-sources (user,project,local), --plugin-dir, --mcp-config, --strict-mcp-config, --agents, --append-system-prompt(-file), --tools, --disallowedTools, --worktree, -p/--output-format stream-json, --no-session-persistence. (7) Repository registry (`ppa repos list`, PAPC config.yaml): pa-platform prefix PAP, main/develop, evidenceWorkspace pa-platform, and a description that still says 'pa-core + claudecode-pa (cpa) + opencode-pa (opa) adapters' (stale). pa-platform-config prefix PAPC is local-only, works on develop directly, and has a stale docs/cpa-claude-code-adapter.md that describes the retired design. (8) Ticket PAP-405 was created in this session (status idea, XL). Local branch feature/PAP-405-cpa-restore was created from develop at d4920cb. The architecture draft is docs/runtime-session-wrapper-architecture.md (untracked). Limits: no Claude Code hook/plugin behaviour was exercised; the capability claims come from --help text and documentation knowledge, so the profile is unverified until phase P4.

## 3. Ticket

PAP-405 was created in this session with Sinh's approval (status `idea`, XL, assignee sinh). The work branch `feature/PAP-405-cpa-restore` was created from develop `d4920cb`; it is not pushed and not yet a linked branch on the ticket.

## 4. Directions

- D0 No change (baseline): Pi stays the only runtime. Claude Code sessions run outside PA with no registry, worktree authority or session log, and Sinh's request is unmet.
- D1 Revert PAP-244 (restore the old claudecode-pa): fast, but it targets contracts that no longer exist (pre-admission, pre-execution-plan, pre-treehouse), mutates ~/.claude/settings.json globally, and cannot capture the foreground session id. Not viable.
- D2 Thin launcher: `cpa` generates the primer and launches claude with a registry started/completed pair, without bridge tools, gates or workspace authority. Low effort, but no safety gate, no PA tools and no treehouse admission make it a second-class, ungoverned runtime.
- D3 Generic session wrapper with runtime capability profiles (selected): hoist the runtime-neutral owners from pi-pa into pa-core, add RuntimeProfile and capability-based mode admission, and implement claudecode-pa as a profile with a bridge (plugin MCP server + hooks) and located workarounds. Highest effort, but it gives parity and governance and makes future runtimes additive.

Capability evidence:

- E1 pa-core runtime-config.ts RETIRED_RUNTIMES/assertSupportedRuntime (read at d4920cb): the single admission choke point that a profile-based admission replaces.
- E2 runtime-api/types.ts RuntimeAdapter (read): spawn/resume/extractActivity/installHooks/describeTools/allocateSessionId are enough for an adapter; no new runtime seam is needed beyond RuntimeProfile/RuntimeBridge.
- E3 claude --help 2.1.337 (observed): flags for pre-allocated session id, per-launch settings, plugin dir, strict MCP, sub-agents, system-prompt file, tool allow/deny and built-in worktree are present. Hook semantics (SessionEnd on signal, transcript_path field) are documented but not observed here.
- E4 git show 13ded00^:packages/claudecode-pa (read): the retired CPA wrote hooks into ~/.claude/settings.json, forced --permission-mode auto and could not capture a foreground session id. These are lessons, not reuse.
- E5 pi-pa pi-extension (read): the Pi capabilities that must be matched or explicitly degraded are listed in the profile tables of docs/runtime-session-wrapper-architecture.md section 10.

**Direction:** D3. Sinh selected 'Full runtime restore' (AskUserQuestion, this session), then asked for a generic architecture with per-runtime limitation workarounds, foreground only, no resume, plus team/mode setup and treehouse/worktree support. D1 is not viable (E4) and D2 does not meet the governance requirements (R-03, R-05, R-06).

## 5. Technical design

A seven-stage runtime-neutral session wrapper (admit, setup, workspace, envelope, launch, observe, finalize) owned by pa-core. Each runtime package supplies a RuntimeProfile (tier per capability RC-*), a RuntimeAdapter, a RuntimeBridge and any workarounds under src/workarounds/<capability>.ts. Mode admission compares the capabilities a mode requires with the runtime's profile before any effect. Claude Code is delivered as claudecode-pa: a per-deployment envelope config (settings.json, plugin dir with hooks, MCP server, skills and commands, agents.json, mcp.json), a pre-allocated --session-id, the primer via --append-system-prompt-file, and cwd = plan.repositoryCwd. Full design: docs/runtime-session-wrapper-architecture.md.

### Components

- pa-core deploy/treehouse.ts, deploy/ticket-worktree.ts, deploy/finalize.ts (hoisted from pi-pa, behaviour unchanged)
- pa-core runtime-api/profile.ts: CapabilityId, CapabilityTier, RuntimeProfile, and admitModeForRuntime()
- pa-core neutral tool handlers (or a session-host package): the pa_* handler bodies, with Pi adapters kept as thin wrappers
- pa-core neutral context collectors (context-state, git-context-state)
- pa-core session-log fallback generator (deterministic, from activity.jsonl + transcript tail)
- packages/claudecode-pa: cli.ts (`cpa`), profile.ts, adapter.ts, deploy.ts (CoreExecutionHooks), bridge/ (hook handler, MCP server, commands, statusline), workarounds/
- PAPC: repository description refresh, retirement of the stale cpa doc, mode/team runtime-requirement declarations where needed

### Interfaces

- RuntimeProfile { runtime, version, capabilities: Record<CapabilityId,{tier,via,note?}>, supportedModes? } is consumed by admission (stage 1); a failure is the bounded five-field 'Deployment not started' blocker.
- RuntimeBridge.prepare(BridgeInput) -> { args, env, files }. It writes only inside the deploy dir (0700/0600). Errors abort before emitStartedEvent.
- ClaudeCodeAdapter.spawn(SpawnOpts{mode: foreground|dry-run}) -> SpawnResult{sessionId (pre-allocated), exitCode, logFile}. resume() throws 'Session not resumed'.
- runtime-completion.json sidecar (generalized from pi-foreground-completion.json, same bounds) is written by the neutral pa_registry complete handler and read by pa-core finalize.
- Bridge hooks: SessionStart, UserPromptSubmit, PreToolUse (fail-closed), PostToolUse, SubagentStop, PreCompact, Stop, SessionEnd. They map to activity kinds session_start, user_prompt, tool_call/tool_denied, tool_result, agent_stop, compaction, session_end.
- MCP server pa-mcp (stdio) exposes the v1 pa_* tools, re-validates PA_DEPLOYMENT_ID against the registry started event, and enforces capability policy inside each handler.

### Data flows

- Team/mode YAML (PAPC) -> loadTeamConfig/resolveDeployMode/resolveRuntimeConfig -> generatePrimer -> deployDir/primer.md -> --append-system-prompt-file; team.agents/mode.agents -> agents.json -> --agents; resolved skills -> plugin skills/.
- Request --repo/--ticket/--ticket-worktree -> resolveExecutionPlan + admission -> treehouse selectExisting + lease + ticket slot -> plan.repositoryCwd -> spawn cwd; the lease fields go into the started event.
- Claude hooks -> activity.jsonl; SessionEnd/exit -> transcript.claudecode.jsonl copy; agent -> pa_registry complete -> runtime-completion.json; wrapper exit -> finalize -> completed/crashed event -> lease/slot/treehouse release -> sessions/<id>-session.md (agent-written or fallback).

### State behaviour

- Registry: started (before spawn) -> pid -> [ticket-associated] -> completed{success|partial|failed} | crashed, written exactly once via reconcileTerminalRegistryEvent/ensureTerminalRegistryMarker.
- Terminal mapping: sidecar success + exit 0 -> success; sidecar partial/failed -> as staged; no sidecar + exit 0 -> partial; no sidecar + non-zero exit or signal -> crashed.
- Leases, ticket slots and treehouse binding are released only after the terminal event is durable.
- The session id file is correlation only. CPA records are never resumable (assertPiResumeRuntime is unchanged and rejects them).

### Failure and recovery

- An admission or capability-profile mismatch fails before the deploy dir, events or lease exist (bounded blocker, no effects).
- Bridge prepare or spawn failure after started: emit completed failed with a redacted reason, release the lease, keep the envelope for inspection.
- Hook handler crash: PreToolUse fails closed (deny); observation hooks fail open with a cpa.log diagnostic.
- SessionEnd not fired (signal): the wrapper copies the transcript from ~/.claude/projects/<slug>/<uuid>.jsonl after exit (RC-LIFE workaround).
- Wrapper killed: the pid event plus the envelope allow existing stale-deployment reconciliation (PAP-395/PAP-401 direction) to close the record; nothing is auto-retried.
- Missing completion: the deterministic fallback session log is marked fallback:true and never overwrites an agent-written log.

### Decisions

- Generic first: hoist the neutral owners out of pi-pa before any CPA code (refactor-only phase, gated by unchanged Pi tests).
- Capability profiles with tiers native/emulated/degraded/unsupported. Workarounds live only in the needing runtime's package and are listed in its profile with location and residual risk.
- Foreground plus dry-run only for CPA v1; no resume; no Agent API execution.
- Nothing is ever written to ~/.claude; all CPA config is per-launch inside the deploy dir.
- A non-anthropic mode provider is an admission blocker for CPA, not silently ignored.
- pa-context/pa-git-context on CPA become read-only slash-command snapshots plus a statusLine (RC-UI degraded).
- CPA v1 rejects document_profile modes, workflow-pinned modes, builder background children and modes that need interactive select; repo-setup waits for pa_repo_setup over MCP.

### Requirements

| ID | Statement | Source |
|---|---|---|
| R-01 | pa-core decides admission, setup, workspace, primer, registry and finalization identically for every runtime. Runtime packages only translate decisions into launch inputs and report runtime facts. | Sinh: 'generic support overall' (this session); design doc section 1 |
| R-02 | Each runtime declares a RuntimeProfile with a tier for every capability RC-*. A mode that requires an unsupported capability (or a degraded one without opt-in) is rejected before any deploy dir, registry event, lease or spawn. | Sinh: 'identify place/limitation/workaround for each runtime'; design doc section 2 |
| R-03 | Runtime-specific workarounds live only in the runtime's package (src/workarounds/<capability>.ts or src/bridge/), are listed in its profile with location and residual risk, fail closed for safety capabilities, and have a fake-runtime test. | Sinh request; design doc section 3.3 |
| R-04 | `cpa deploy <team> [--mode m]` builds the primer and setup from PAPC team/mode config (objective, context, agents, skills, model, capability policy, variables) through the same pa-core functions as Pi. | Sinh: 'allow team/mode setup primer + setup' |
| R-05 | `cpa deploy` supports ordinary, --repo and --ticket --ticket-worktree workspaces using the same admission, treehouse lease, ticket slot and release owners as Pi. The Claude session runs with cwd = plan.repositoryCwd and cannot create its own worktrees or leave the admitted roots. | Sinh: 'along with treehouse / worktree setup' |
| R-06 | Every CPA session registers started (runtime=claudecode, binary=cpa, profile version, setup and workspace fields), pid and exactly one terminal event, using the same terminal-status rules as Pi. | Sinh: 'register the information in pa system' |
| R-07 | Every CPA session leaves activity.jsonl, a transcript copy and a session log in sessions/<id>-session.md (agent-written via pa_registry complete, or a deterministic fallback marked fallback:true). | Sinh: 'keep track of session log' |
| R-08 | CPA does not support resume. `--resume` is rejected, adapter.resume() throws a bounded blocker, and CPA records never pass resume admission. | Sinh: 'no resume needed' |
| R-09 | CPA never writes to ~/.claude. All Claude configuration is passed per launch from the deploy dir, isolated from the operator's personal settings, plugins and MCP servers. | Retired-CPA lesson (E4); design doc section 10.2 |
| R-10 | The CPA session exposes the PA tools needed by supported modes (at least pa_ticket, pa_ticket_status, pa_bulletin, pa_status, pa_registry, pa_handoff, pa_ticket_branch, pa_workspace) backed by the same pa-core services as the Pi tools. | Sinh: 'plugin/extension similar to what I implement for pi with ppa' |
| R-11 | pa-context and pa-git-context are available on CPA as read-only snapshot commands plus a statusLine, fed by the same neutral collectors as Pi. | Sinh: 'such as pa-context / pa-git-context' |
| R-12 | Pi behaviour, tests and installed contracts are unchanged; opencode/droid stay retired; Agent API execution stays closed for all runtimes. | PAP-398 decisions; AGENTS.md |
| R-13 | The PAPC config no longer carries stale CPA/OPA claims: the repository description is accurate, docs/cpa-claude-code-adapter.md is replaced by a pointer to the new architecture, and mode runtime requirements are declarable where needed. | PAPC config.yaml and docs inspection (discovery item 7) |

### Non-goals

- Resume of CPA sessions
- Background/headless CPA and builder child deployments on CPA (later ticket)
- Agent API execution for any runtime
- Restoring OpenCode/OPA or Droid/DPA
- Custom interactive TUI overlays or shortcuts in Claude Code
- Changing Pi's RC-ISOLATE degradation (separate ticket if wanted)
- Installation or release of a new ppa/cpa version (follows docs/release-process.md separately)

### Acceptance criteria

| ID | Requirements | Scenario | Expected |
|---|---|---|---|
| AC-01 | R-01, R-12 | After phase P1 (hoist), run the full pa-platform test suite on the branch. | All existing Pi tests pass unchanged. pi-pa imports treehouse, ticket-worktree and finalize from pa-core. No Pi test file is edited except for import paths. |
| AC-02 | R-02 | cpa deploy with a mode that declares a required capability the claudecode profile marks unsupported (fixture: document_profile mode). | Exit non-zero with a bounded five-field 'Deployment not started' blocker naming the capability and the mode. No deploy dir, registry event, lease or claude spawn (fake binary invocation count 0). |
| AC-03 | R-02, R-12 | The runtime-retirement test is run with opencode, droid, opa and dpa. | Every retired runtime is still rejected before effects. claudecode is accepted by CLI admission but rejected by Agent API validation and by resume. |
| AC-04 | R-04 | cpa deploy <fixture-team> --mode work --dry-run, with agents [a,b], mode.agents [a], skills [s1] and objective O. | Prints argv containing --append-system-prompt-file <deployDir>/primer.md and --agents agents.json with only agent a. primer.md contains O and the deployment-context block. The plugin skills dir contains only s1. No spawn and no started event. |
| AC-05 | R-04 | cpa deploy with a mode provider 'openai' and no --model. | Admission blocker 'Claude Code supports provider anthropic only'. No effects. |
| AC-06 | R-05 | cpa deploy --ticket PAP-T --ticket-worktree against a fixture repo with an existing treehouse lease. | The fake claude is spawned with cwd = the lease path. The started event carries worktree_root, treehouse_lease_id and ticket_slot_id. After exit the lease and slot are released after the terminal event (ordering asserted). |
| AC-07 | R-05, R-03 | Inside a CPA session, a PreToolUse payload for Edit with file_path outside worktreeRoot, and one for the EnterWorktree tool. | The hook returns deny with a reason, a tool_denied activity event is written, and the file is unchanged. If the hook handler throws, the result is still deny. |
| AC-08 | R-06, R-07 | The fake claude runs hooks SessionStart, PostToolUse, then pa_registry complete status=success, then SessionEnd and exits 0. | The registry shows started, pid and one completed success with log_file. activity.jsonl contains session_start, tool_result and session_end. transcript.claudecode.jsonl exists. sessions/<id>-session.md is the agent-written log. |
| AC-09 | R-06, R-07 | The fake claude exits 0 without completion, and separately is killed by SIGTERM without SessionEnd. | Case 1: completed partial plus a fallback session log with fallback:true. Case 2: crashed, and the transcript is copied by the wrapper workaround. Exactly one terminal event in both cases. |
| AC-10 | R-08 | cpa deploy --resume d-xxxxxx, and a direct adapter.resume() call. | CLI rejects with a bounded blocker before effects. adapter.resume throws 'Session not resumed'. ppa resume of a claudecode record is rejected by assertPiResumeRuntime. |
| AC-11 | R-09 | Run AC-08 with HOME pointing at a temp dir containing a sentinel ~/.claude/settings.json and plugins. | The sentinel files are byte-identical afterwards. The claude argv includes --setting-sources (isolation value from P4 verification), --settings, --strict-mcp-config and --plugin-dir inside the deploy dir. |
| AC-12 | R-10 | An MCP client calls pa_ticket show PAP-T and pa_status with PA_DEPLOYMENT_ID set, and once with a forged id. | Valid id: results equal the Pi tool results for the same pa-core state. Forged id: a bounded refusal and no reads. |
| AC-13 | R-11 | Run /pa-git-context and the statusLine script in a fixture worktree with 2 modified files on branch feature/PAP-T-x. | The output shows the branch, 2 changed files and the ticket. It is produced by the same collector as Pi's pa-git-context. The worktree is unchanged. |
| AC-14 | R-13 | Inspect PAPC after the PAPC phase. | The config.yaml pa-platform description lists the actual runtimes. docs/cpa-claude-code-adapter.md points to the pa-platform architecture doc. `npm run validate:contract` and `npm run test:contract` pass. |
| AC-15 | R-04, R-05, R-06, R-07 | Installed smoke: real claude 2.1.x, `cpa deploy rogue-one` (or another supported team), one tool call, then pa_registry complete and /exit. | Observed by Sinh: session in the expected cwd, PA tools visible, status shows completed success, session log present, ~/.claude unchanged. |

## 6. Challenge (risks)

- RK-01 Reverses part of PAP-398 (Pi-only). Mitigation: CLI foreground only, API/resume closed, retirement tests keep the other runtimes rejected. Owner: Sinh (decision), Builder (tests).
- RK-02 The P1 hoist could change Pi behaviour subtly (treehouse/finalize ordering). Mitigation: refactor-only phase, unchanged Pi tests, its own commit. Residual: installed-only behaviours are not covered by source tests.
- RK-03 Claude Code hook/plugin semantics differ from assumptions (SessionEnd on signal, isolation flag values, plugin skill names). Mitigation: P4 verification before P5; the profile tiers are updated from evidence.
- RK-04 Claude Code updates change flags or hook payloads. Mitigation: profile version, argv builder tests, installed smoke per release; pin the tested version range in the profile note.
- RK-05 RC-TOOLSET emulation: the model sees tools it cannot use and may waste turns. Mitigation: the primer explains phase restrictions; handlers return clear refusals.
- RK-06 Built-in Bash gating by hook is weaker than Pi's replaced bash tool. Mitigation: the pa-core shell-operand policy is applied in PreToolUse, fail-closed; the MCP bash alternative is decided in P6.
- RK-07 Scope size (XL). Mitigation: phases land as separate reviewable commits/PRs into develop; P1-P3 have value for Pi independently.

**Recovery:** Each phase is a separate commit or PR on feature/PAP-405-cpa-restore merged into develop only after review. If P1 shows any Pi regression, revert that commit and stop dependent phases. If P4 disproves a required capability (for example no workable isolation), the profile marks it degraded/unsupported, the affected modes are rejected by admission, and the plan returns to Stage 5 for that capability. CPA can be disabled again by re-adding claudecode to RETIRED_RUNTIMES without touching Pi.

## 7. Plan

| Phase | Purpose | Depends on | Checks |
|---|---|---|---|
| P1 | Hoist runtime-neutral owners out of pi-pa (refactor only). | — | V-01 |
| P2 | Runtime profiles and capability-based admission (Pi codified, no behaviour change). | P1 | V-01, V-02 |
| P3 | Neutral PA tool handlers. | P1 | V-01, V-04 |
| P4 | Verify the Claude Code capability assumptions before building on them. | — | V-08 |
| P5 | Re-admit claudecode and build the CPA core (adapter, envelope, finalize). | P1, P2, P4 | V-02, V-03 |
| P6 | CPA bridge: hooks, MCP server, setup materialization, workarounds. | P3, P5 | V-03, V-04, V-07 |
| P7 | Workspace parity and context views. | P1, P6 | V-03, V-04 |
| P8 | Packaging, docs and PAPC config alignment. | P5, P6, P7 | V-05, V-09 |
| P9 | Installed verification and UAT. | P8 | V-06 |

### P1 — Hoist runtime-neutral owners out of pi-pa (refactor only).

Inputs: pi-pa/src/treehouse.ts; pi-pa/src/deploy.ts ticket-worktree and terminal writer; pa-core registry completion sidecar; pi-extension context collectors

- Move TreehouseClient, ticket-worktree selection, finalize/terminal writer and the context collectors into pa-core
- Generalize the completion sidecar to runtime-completion.json while still reading the Pi filename
- Rename beginPiLaunchLifecycle to beginRuntimeLaunchLifecycle(runtime) with a Pi alias
- Keep pi-pa behaviour byte-identical

Outputs: pa-core deploy/treehouse.ts, deploy/ticket-worktree.ts, deploy/finalize.ts; pi-pa importing from pa-core

### P2 — Runtime profiles and capability-based admission (Pi codified, no behaviour change).

Inputs: P1; design doc sections 2-3

- Add CapabilityId/CapabilityTier/RuntimeProfile and admitModeForRuntime()
- Write piProfile (section 10.1) in pi-pa
- Derive mode capability requirements (document_profile, workflow, builder child, interactive select)
- Record runtime-profile/<v> in the started note

Outputs: pa-core runtime-api/profile.ts; pi-pa/src/profile.ts

### P3 — Neutral PA tool handlers.

Inputs: 17 pi-extension *-tool.ts modules

- Split each v1 tool (R-10 list) into a neutral handler (schema + pa-core call + bounded result) and a thin Pi adapter
- Keep Pi tool names, schemas and results identical

Outputs: pa-core tools/ (or packages/session-host)

### P4 — Verify the Claude Code capability assumptions before building on them.

Inputs: claude 2.1.337; design doc section 12 open questions

- Run a scratch claude session (outside PA) with --settings/--plugin-dir/--strict-mcp-config/--setting-sources and a logging hook
- Record SessionStart/SessionEnd payload fields, SessionEnd on SIGINT/SIGTERM//exit, EnterWorktree denial, plugin skill naming, MCP elicitation
- Update the claudecode profile tiers and workaround list from the observations

Outputs: plans/.../p4-claude-capability-evidence.md; updated section 10.2 profile

### P5 — Re-admit claudecode and build the CPA core (adapter, envelope, finalize).

Inputs: P1; P2; P4

- RuntimeName = pi | claudecode; remove claudecode/cpa from RETIRED_RUNTIMES; keep API and resume rejection
- Create packages/claudecode-pa: cli (`cpa`), profile, adapter (foreground + dry-run, allocateSessionId, resume throws), deploy hooks using pa-core finalize
- Envelope writer (0700/0600) and argv builder
- Update runtime-retirement.test.ts per AC-03
- Test with a fake claude binary

Outputs: packages/claudecode-pa; pa-core admission changes

### P6 — CPA bridge: hooks, MCP server, setup materialization, workarounds.

Inputs: P3; P5

- Hook handler (Node, imports pa-core policy) for the 8 hook events
- pa-mcp stdio server exposing the v1 tools with session binding
- agents.json and skills materialization from the setup
- Workarounds: rc-toolset, rc-toolset-bash, rc-life-end, rc-workspace
- Fallback session-log generator in pa-core

Outputs: claudecode-pa/src/bridge/*; claudecode-pa/src/workarounds/*

### P7 — Workspace parity and context views.

Inputs: P1; P6

- Wire --repo and --ticket --ticket-worktree through the hoisted owners
- Release ordering after the terminal event
- /pa-context, /pa-git-context commands and the statusLine script on the neutral collectors

Outputs: CPA workspace support; bridge commands and statusline

### P8 — Packaging, docs and PAPC config alignment.

Inputs: P5-P7

- flake.nix cpa output, completions/cpa.fish via scripts/dev/generate_completions.sh
- README and docs (architecture doc final, cpa user doc), CLI-message-standard review of the new messages
- PAPC (separate PAPC ticket, develop branch): refresh the pa-platform repo description, replace docs/cpa-claude-code-adapter.md, declare mode runtime requirements if needed

Outputs: Nix output cpa; docs; PAPC commit

### P9 — Installed verification and UAT.

Inputs: P8 built candidate

- Sinh installs the candidate per docs/release-process.md (separate authorization)
- Run UAT-01..UAT-03

Outputs: UAT results record

### Validation matrix

| ID | Criteria | Method | Command | Owner | Expected | Evidence |
|---|---|---|---|---|---|---|
| V-01 | AC-01 | command | `corepack pnpm typecheck && corepack pnpm build && corepack pnpm test` | Builder | All pass with no Pi test changes beyond import paths | command output plus a git diff --stat of the test files |
| V-02 | AC-02, AC-03, AC-05, AC-10 | command | `corepack pnpm --filter @pa-platform/pa-core test:source && corepack pnpm --filter @pa-platform/claudecode-pa test:source` | Builder | Admission and blocker tests pass; fake-binary spawn count 0 for rejected cases | test output |
| V-03 | AC-04, AC-06, AC-08, AC-09, AC-11 | scenario | — | Builder | Fake-claude integration fixtures produce the expected argv, cwd, registry sequence, files and untouched HOME | fixture test output and registry dumps |
| V-04 | AC-07, AC-12, AC-13 | command | `corepack pnpm --filter @pa-platform/claudecode-pa test:source` | Builder | Hook, MCP and context tests pass, including the fail-closed case | test output |
| V-05 | AC-14 | command | `cd ~/git-repos/sinh-x/tools/pa-platform-config && git diff --check && npm run validate:contract && npm run test:contract` | Builder (PAPC) | All pass | command output |
| V-06 | AC-15 | human | — | Sinh | UAT-01..03 observed as described | UAT results record with deployment ids |
| V-07 | AC-02, AC-07, AC-11 | inspection | — | Reviewer | Every workaround is listed in the claudecode profile with location and residual risk; safety workarounds fail closed; no writes to ~/.claude | reviewer report |
| V-08 | AC-09, AC-11 | inspection | — | Builder | The P4 evidence file records an observed result or an explicit not-observed for each open question (isolation value, SessionEnd on signal, hook payload fields, worktree denial, plugin skill names, elicitation), and the claudecode profile tiers match it | plans/2026-12-09-PAP-405-cpa-runtime-restore/p4-claude-capability-evidence.md |
| V-09 | AC-15 | command | `corepack pnpm completions && corepack pnpm nix:smoke && corepack pnpm secrets:scan` | Builder | Completions include cpa; the Nix output provides a runnable cpa; no secrets flagged | command output |

### UAT plan (all Not run)

| ID | Criteria | Observer | Setup and action | Expected |
|---|---|---|---|---|
| UAT-01 | AC-15, AC-04 | Sinh, installed candidate | `cpa deploy rogue-one` in pa-platform; ask the agent to list its PA tools | Claude TUI opens; PA tools listed; `ppa status` shows a claudecode deployment running |
| UAT-02 | AC-15, AC-06 | Sinh | `cpa deploy <team> --ticket PAP-T --ticket-worktree`; ask for `pwd` and `/pa-git-context` | The cwd is the treehouse worktree; the snapshot shows the ticket branch |
| UAT-03 | AC-15, AC-08, AC-11 | Sinh | Agent calls pa_registry complete then /exit; inspect `ppa status <id>`, the session log and ~/.claude | completed success; session log present; ~/.claude unchanged |

### Branch scope

```json
{
  "baseBranch": "develop",
  "workBranch": "feature/PAP-405-cpa-restore",
  "policyRef": "pa-platform AGENTS.md Branch Strategy; PAPC config.yaml repos.pa-platform (mainBranch main, developBranch develop)",
  "preparation": "dedicated-feature-ref",
  "repositoryRoot": "/home/sinh/git-repos/sinh-x/tools/pa-platform",
  "baseSha": "d4920cbab654d60b4eb2c361b0c0254a2c852393"
}
```

## 8. Approve

Pending Sinh's review of this exact content (SHA above). Approval does not launch implementation.

## Evidence

- EV-01 git log/show 13ded00 (PAP-244) and 5e051b7 (PAP-398) at develop d4920cb: CPA and OPA retirement scope
- EV-02 packages/pa-core/src/deploy/runtime-config.ts lines 1-45 at d4920cb: RETIRED_RUNTIMES and admission helpers
- EV-03 grep of RETIRED_RUNTIMES/assertSupportedRuntime/assertPiResumeRuntime: 7 non-test files across pa-core and pi-pa
- EV-04 packages/pa-core/src/runtime-api/types.ts lines 1-100: SpawnOpts, SpawnResult, RuntimeAdapter
- EV-05 packages/pa-core/src/registry/index.ts lines 20-80: pi-foreground-completion sidecar contract
- EV-06 packages/pi-pa/src/deploy.ts (imports, lines 331-490, 1212-1290, 1285, 1499): Pi lifecycle, treehouse, finalize
- EV-07 packages/pi-pa/src/pi-extension (grep of registerTool/on/setActiveTools/registerShortcut; git-context-ui.ts lines 1-40): Pi extension capabilities
- EV-08 claude --version 2.1.337 and claude --help (observed 2026-12-09): available flags
- EV-09 git show 13ded00^:packages/claudecode-pa/src/adapter.ts and plugins/pa-claude-hooks.ts: retired CPA behaviour
- EV-10 ppa repos list and pa-platform-config config.yaml lines 1-60: repository registry, prefixes, branch policy, stale description
- EV-11 pa-platform-config docs/workflow/requirements-design.md, templates/analyst-stage-outputs.md, analyst-report-quality.md, contracts/delivery-artifacts-v1.schema.json, docs/deployment-artifact-routing/policy.md: package format and routing
- EV-12 ppa ticket show PAP-405: ticket identity and status idea
- EV-13 docs/runtime-session-wrapper-architecture.md (draft, this branch): the full architecture

## Unresolved questions

| Question | Impact | Owner | Next action |
|---|---|---|---|
| Should a repository CLAUDE.md/AGENTS.md still load into CPA sessions (project setting source) or be fully isolated, with guidance delivered only by the primer? | Determines the --setting-sources value (AC-11) and whether repository guidance is duplicated. | Sinh | Decide after the P4 evidence shows what each value loads. |
| Built-in Bash on CPA: hook-gated, or denied and replaced by an MCP bash tool? | Safety parity with Pi versus usability. Affects RK-06 and P6 scope. | Sinh with Builder | Choose in P6 from the P4 evidence. |
| Should the PAPC changes (R-13) use a separate PAPC ticket, as the config repo's ticket prefix suggests? | Ticket hygiene and PAPC develop-branch commit attribution. | Sinh | Confirm at the Stage 8 review; create the PAPC ticket on approval. |
| This package was produced from a standalone Claude Code session, not a PA deployment, so there is no deployment id or deployment artifact home. Is the repository plans/ location acceptable for this package? | The full pa-analysis-package/v2 envelope requires report.deploymentId (d-*). Only the content plus its hash can be produced without forging an id. | Sinh | Accept the plans/ location, or re-run as analyst/analyze under ppa to produce a deployment-homed package. |
