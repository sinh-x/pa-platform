# CLI Reference

Reference for `ppa`, the public CLI for Pi deployments and shared PA services.

> **Source of truth:** `packages/pa-core/src/cli/commands/` (command implementations), `packages/pa-core/src/cli/core-command.ts` (dispatch), and each adapter's `adapter.ts` (provider/model mapping).
> **Last updated:** 2026-09-07

## Table of Contents

- [Conventions](#conventions)
- [Global Flags](#global-flags)
- [Command Index](#command-index)
- [status](#status)
- [deploy](#deploy)
- [evaluate](#evaluate)
- [serve (start / stop / restart / serve-status)](#serve-start--stop--restart--serve-status)
- [schedule](#schedule)
- [remove-timer](#remove-timer)
- [board](#board)
- [branch](#branch)
- [teams](#teams)
- [registry](#registry)
- [ticket](#ticket)
- [bulletin](#bulletin)
- [health](#health)
- [trash](#trash)
- [codectx](#codectx)
- [timers](#timers)
- [signal](#signal)
- [semantic](#semantic)
- [repos](#repos)
- [usage](#usage)
- [Subcommand Count Summary](#subcommand-count-summary)

---

## Conventions

- **Binary:** `ppa` dispatches through the shared core.
- **Help:** Every command accepts `--help` / `-h` (and bare `help` for most). With no arguments, most commands print their help text.
- **Boolean flags** are presence-only (`--flag`); **value flags** require the next argument to be a non-flag value (`--flag value`).
- **Exit codes:** `0` on success, `1` on error (error message written to stderr).
- **Project resolution:** Commands that take `--project` resolve via `repos.yaml` (see [Configuration](./configuration.md)). When run inside a registered repo, `--project` is optional (CWD-detected).
- **Assignee convention:** Use `<team>/<agent>` (e.g. `builder/team-manager`); `sinh` needs no prefix.
- **Sanitization:** Free-text inputs (ticket titles, summaries, comments, bulletin titles/messages) are sanitized for control/invalid characters; warnings are printed to stderr when characters are removed.

## Global Flags

| Flag | Behavior |
|------|----------|
| `--help`, `-h` | Print help for the current command/subcommand and exit 0. |
| `--version`, `-V` | Print `ppa <version>` and exit 0. |

## Command Index

19 top-level commands are dispatched by `runCoreCommand` (the four serve-lifecycle verbs `serve` / `stop` / `restart` / `serve-status` are grouped as one "serve" command with four actions):

| # | Command | Subcommands | Summary |
|---|---------|-------------|---------|
| 1 | [status](#status) | — | Show deployment status and activity |
| 2 | [deploy](#deploy) | — | Deploy a team configuration |
| 3 | [evaluate](#evaluate) | — | Evaluate a completed deployment |
| 4 | [serve](#serve-start--stop--restart--serve-status) | start, stop, restart, status | Start/stop/restart/status the Agent API server |
| 5 | [schedule](#schedule) | — | Schedule a recurring deployment timer (systemd) |
| 6 | [remove-timer](#remove-timer) | — | Remove a scheduled timer |
| 7 | [board](#board) | — | Display the project board |
| 8 | [branch](#branch) | create, validate | Manage feature branches |
| 9 | [teams](#teams) | — | List teams or show team details |
| 10 | [registry](#registry) | list, show, complete, update, search, analytics, clean, sweep | Manage the deployment registry |
| 11 | [ticket](#ticket) | list, show, create, update, comment, attach, move, delete, archive, unarchive, check-refs, subticket | Manage tickets |
| 12 | [bulletin](#bulletin) | list, create, resolve | Manage bulletins |
| 13 | [health](#health) | — | Show system health report |
| 14 | [trash](#trash) | list, move, show, restore, purge | Manage soft-deleted files |
| 15 | [codectx](#codectx) | analyze, refresh, summary, status, query, exists | Manage code context graphs |
| 16 | [timers](#timers) | — | List active systemd timers |
| 17 | [signal](#signal) | collect | Manage Signal note-to-self collection |
| 18 | [semantic](#semantic) | rebuild, refresh, query, briefing | Semantic briefing and search |
| 19 | [repos](#repos) | list | List registered repositories |
| 20 | [usage](#usage) | daily | Daily AI usage from saved Pi, Claude Code and Codex sessions (read-only; PAP-404, added after the count note below) |

> **Note on count:** The dispatch in `core-command.ts` routes 22 distinct command names. The four serve-lifecycle verbs (`serve`, `stop`, `restart`, `serve-status`) are grouped here as a single "serve" command with four actions, yielding the 19 top-level commands referenced in the requirements plan. Each verb is documented individually below for clarity.

---

## status

Show deployment status and activity. With no deploy-id, lists deployments; with a deploy-id, shows details or a sub-view.

**Usage:** `status [deploy-id] [options]`

**Options:**

| Flag | Value | Description |
|------|-------|-------------|
| `--running` | — | Show only currently running deployments (live PIDs) |
| `--today` | — | Show deployments started today |
| `--wait` | — | Wait for a deployment to finish (requires `deploy-id`) |
| `--report` | — | Show the work report for a deployment (standalone) |
| `--artifacts` | — | List workspace files for a deployment (standalone) |
| `--activity` | — | Show activity timeline for a deployment |
| `--verbose` | — | Include noise events in activity output (requires `--activity`) |
| `--team <name>` | team name | Filter deployments by team |
| `--recent <n>` | positive int | Show only the N most recent deployments |

**Combinator rules:**
- `--wait` requires a `deploy-id`; `--wait` implies `--activity`.
- `--verbose` requires `--activity`.
- `--report` and `--artifacts` are standalone and not combinable with `--wait`, `--activity`, or each other.

**Wait timeout:** None by default. `status --wait` does not inherit deployment planning metadata. An explicit `PA_STATUS_WAIT_TIMEOUT` limits only how long the command waits; it does not stop the deployment. Poll interval: 10s. If the recorded PID is dead while status is still `running`, a `crashed` registry event is appended.

**Examples:**
```bash
ppa status
ppa status d-abc123
ppa status d-abc123 --activity
ppa status d-abc123 --wait
ppa status --running
ppa status --today
ppa status --team builder --recent 5
```

### Default single-deployment detail

Default `status <deploy-id>` uses the same detail formatter through `ppa`. It emits exactly one Team line. A non-empty recorded mode is appended to the team with a slash—for example, `  Team:     builder/implement`. If mode is absent or empty, the exact team-only fallback remains `  Team:     builder`; no slash or synthetic mode is added. This formatting uses fields already loaded with the deployment, performs no additional file or database I/O, and does not add a Team/mode header to status lists, `--activity`, `--wait`, `--report`, or `--artifacts`. The change is intentionally limited to human-readable default detail; registry storage, events, and structured APIs retain separate team and mode fields.

For an admitted protected Pi `requirements/review-auto`, the existing header
also renders exactly three candidate lines from optional `review_checkout`:

```text
  Review Candidate: <exact-physical-linked-worktree-root>
  Review Branch: <exact-ticket-branch> base=<40-lowercase-hex-base> feature=<40-lowercase-hex-Feature-SHA>
  Review Lease: <existing-lease-id> (<exact-pa:repoKey:ticket-holder>)
```

`Repo Root` remains canonical; distinct `Worktree` and the review candidate
identify execution. Team/mode formatting is unchanged, and read-only review has
no builder `Repo Slot`, `Ticket Slot`, or `Repo Permit` line. The exact candidate
is preserved in terminal status. Registry JSON and GET deployment status expose
optional `review_checkout`; ordinary/legacy rows omit it rather than inventing
candidate evidence. Terminal review reservation finalization never returns or
changes the Treehouse lease. See [the exact data shape](./data-models.md#reviewcheckoutcorrelationevidence).

Default detail appends the latest managed session task snapshot after the normal header, regardless of runtime. The Pi todo extension produces the version-1 sidecar at `$PA_DEPLOYMENT_DIR/deployment-tasks.json` after `session_start` restoration, each `session_tree` active-branch change, and every todo result. Each successful callback synchronously replaces the sidecar, so the next status invocation sees a complete snapshot without polling. The snapshot contains deployment identity, an ISO update timestamp, the complete ordered task array, monotonic `nextId`, lifecycle statuses, and dependency IDs. A private temporary file is atomically renamed into place with final mode `0600`; a failed write is non-fatal, leaves prior complete evidence intact, and records a bounded activity diagnostic. The last successful sidecar is retained through success, partial completion, failure, and crash reconciliation.

A valid snapshot renders in stable `order`/`id` order, for example:

```text
Session tasks: 1/4 completed
  Freshness: 2026-08-29T12:34:56.000Z
  ✓ #8 Discover
  ▶ #2 Implement ← #8
  ○ #7 Verify ← #8,#2
  − #5 Cancelled ← #8
```

Markers are shared with Pi's Alt+I view: `○` pending, `▶` in progress, `✓` completed, and `−` cancelled. Dependencies follow `←`, and at most one task is active. Completed excludes cancelled tasks, while total includes every task. A valid zero-task snapshot renders `Session tasks: 0/0 completed`, freshness, and `No session tasks`.

Status checks the file size and rejects snapshots larger than 5 MiB before JSON parsing. Missing, malformed, unsupported-version, deployment-mismatched, oversized, or unreadable evidence produces a bounded, non-fatal `Session tasks: unavailable` section with a `Tasks unavailable` reason. The otherwise valid deployment lookup still exits 0. The rendered task section never exceeds 50 KiB or 2,000 lines; when either limit would be exceeded it keeps the header and emits an explicit count-bearing omission notice. ANSI escapes and terminal control characters are removed, and embedded line separators are normalized so each task occupies one terminal-safe row.

CPA projects accepted native Task changes into the same snapshot. Status does not infer tasks from transcripts, mutate tasks, aggregate child task lists, or change status list/`--activity`/`--wait`/`--report`/`--artifacts` structures. Managed Pi instructions require two-or-more-step work to initialize todos after discovery and before the first target-repository mutation, complete or cancel the prior active task before the next phase starts, and complete or cancel an active task before shutdown. These lifecycle checkpoints are guidance and observable evidence, not a deployment completion gate.

The task snapshot/status path uses no new external runtime dependency. It remains compatible with Node.js `>=22.19.0` and Pi APIs available since `>=0.80.8`; the synchronized `pi-pa` package currently requires Pi `>=0.84.4`.

**Environment:** `PA_STATUS_WAIT_TIMEOUT` (positive integer seconds between 60 and 7200) overrides the wait timeout. Managed Pi snapshot production uses `PA_DEPLOYMENT_DIR` and `PA_DEPLOYMENT_ID`; operators do not need to set them manually for `ppa deploy`.

---

## deploy

Deploy a team configuration. Generates a primer and invokes the selected Pi host.

**Usage:** `deploy <team> [options]`

**Positional:**
- `<team>` — Team name (required). Must match a team config in `teams/`.

**Mode flags:**

| Flag | Value | Description |
|------|-------|-------------|
| `--background` | — | Run detached/headless |
| `--dry-run` | — | Generate primer and plan without invoking Pi |
| `--list-modes` | — | Print available deploy modes for the team |
| `--validate` | — | Validate team config (including skill references) without deploying |

**Deployment options:**

| Flag | Value | Description |
|------|-------|-------------|
| `--mode <mode>` | mode ID | Deploy mode ID (required for actual deployment) |
| `--objective <text>` | string | Inline objective override |
| `--objective-file <path>` | file path | Read objective from a (guarded) local file |
| `--evaluate-deployment <id>` | deploy-id | Generate evaluator primer objective for a completed deployment |
| `--repo <key\|path>` | repository key or exact configured path | Select a registered project. Explicit nested paths, linked worktrees, independent clones, symlink aliases, and unknown paths are rejected before runtime spawn. When omitted, adapters normally infer and execute at the registered root; PPA alone may authenticate and preserve an existing linked-worktree CWD. A live PPA orchestrator may address its direct background `builder/implement` child by registered key or exact canonical root; that identifier does not select execution, which remains in the protected parent worktree. Protected fresh Pi `requirements/review-auto` instead selects the sole existing leased ticket candidate before planning; key/canonical path identifies canonical identity, not execution. Explicit linked-worktree paths remain invalid. Other standalone PPA inputs and non-Pi behavior are unchanged. |
| `--ticket <id>` | ticket id | Associate deployment with a ticket |
| `--ticket-worktree` | — | PPA CLI only: select the ticket's sole existing authenticated Treehouse checkout from canonical CWD; requires exact `--ticket` and a non-builder team. No allocation or new authority; supports dry-run/background/same-checkout resume. Excluded from Agent API. |
| `--timeout <seconds>` | int (60–7200) | Legacy planning/finite-authority budget, not a deployment runtime limit |
| `--resume <id>` | deploy-id | Resume a prior deployment |
| `--autonomy <low\|medium\|high>` | level | Override autonomy level (default: medium) |
| `--force` | — | PPA only: recover stale or malformed builder ownership evidence. Never overrides a live builder or bypasses repository identity, sensitive-input, ticket, or runtime guards. |

**Provider options:**

| Flag | Value | Description |
|------|-------|-------------|
| `--provider <name>` | provider | Pi provider override; provide its matching model |
| `--model <name>` | model | Override the selected flat mode model or adapter default |
| `--team-model <name>` | model | Deprecated warning alias for `--model`; final removal is PAP-147 |
| `--agent-model <name>` | model | Rejected; per-agent overrides are PAP-148 |

### PPA existing-ticket selection

```bash
cd /registered/canonical/repository
ppa deploy requirements --mode analyze --ticket PAP-234 --ticket-worktree --dry-run
```

Optional `--repo` accepts only a registered key or exact canonical root, never a
worktree path. Selection requires matching ticket project, exactly one explicit
`materialized` linked branch with full lowercase 40-hex base/HEAD, and exactly
one existing lease held by `pa:<repo-key>:<ticket>`. Only bounded Treehouse v3.1.8
`status --json` is used (15 seconds, 1 MiB). Physical linked-worktree membership,
forward/reverse Git metadata, common directory, branch and HEAD authenticate
before planning and are reread with ticket/lease/live-owner evidence before
preflight/spawn or dry-run completion.

Canonical plan `repoRoot` and registry `repo_root` remain registered; execution,
memory/project root, Pi CWD, `PA_REPO`, `PA_WORKTREE_ROOT`, deployment-context
`cwd`/`repo` and registry `repo` use the exact checkout. Separate immutable
selection evidence grants no builder authority, ticket slot, repository permit,
lineage, mutation lease, borrowing, return or new write rights. Selection does
zero allocation/lifecycle, branch or ticket-write actions. Existing mode/tool
permissions remain authoritative, not a sandbox or immutable post-spawn snapshot.

A process-verified live owner/borrower on that checkout allows `read-only`
`requirements/*` but blocks `non-locking` teams; stale, malformed or ambiguous
ownership rejects without repair even with `--force`. Dry-run spawns no Pi.
`--resume <id>` requires the same flag and ticket, prior canonical repository and
physical checkout plus current authenticated evidence. Rejections precede native
preflight/spawn with Condition, Source, Reason, Correction and Resume Action,
bounded to 2,000 characters. Builder and non-Pi behavior is unchanged; no Agent
API request field is supported.

Paired rollout **PAPC-038** owns eligible non-builder root contracts in
`pa-platform-config`; do not claim broad mode availability before paired
validation. PAPC-037 owns worktree-local dependencies/late canonical
reconciliation; PAPC-031/PAPC-036 cover related integration policy. See
[Pi integration](../pi-pa.md#opt-in-existing-ticket-worktree-selection-ppa-cli-only).

**Repository admission:** ordinary omitted-flag `requirements/*` modes bypass Git status and ownership-lease access; explicit ticket-worktree selection additionally inspects Git and owner/borrower evidence. Protected fresh, non-dry-run Pi `requirements/review-auto` is the existing-only selection exception described below: it authenticates a clean exact candidate and reserves it read-only, without acquiring builder mutation ownership. Registered-primary `builder/*` execution retains its existing exclusive owner. For every PPA CWD-inferred linked worktree, canonical identity remains in `repo_root` and immutable plan `repoRoot`, while runtime `PA_REPO`, `worktree_root`/`PA_WORKTREE_ROOT`, registry `repo`, project access, snapshots, and Pi CWD identify the exact authenticated execution root. Canonical evidence is compared only with the registered key/root pair and runtime evidence only with `worktree_root`; mismatches reject before Pi/native-host preflight or spawn. Authenticated Treehouse ticket builders additionally require exact lease, ticket, branch, lineage, slot, permit, clean/approved-dirty, and selector evidence. Ownership evidence is stored in its physical per-worktree Git directory, with one orchestrator slot plus one implement slot (all non-orchestrator builder modes share implement); sibling worktrees are independent. Ordinary authenticated linked worktrees launch dirty in foreground or background without admission edits; protected Pi review-auto instead requires a clean exact candidate. Dirty primary-root background builders (including REST defaults) still reject before spawn. PPA enforces its supported ownership lifecycle; unsupported runtimes reject before allocation or spawn. Other teams remain non-locking. `--dry-run`, `--list-modes`, and `--validate` never mutate builder ownership.

PPA builder admission separately permits this authenticated exception: a process-verified,
registry-running Pi `builder/orchestrator` owner may launch one direct background
Pi `builder/implement` child for the exact same repository and ticket-linked
feature branch. The parent may pass either the registered repository key or the
exact canonical root. Both forms identify canonical identity only; protected
parent evidence selects the existing authenticated worktree. Child CWD,
`PA_REPO`, `PA_WORKTREE_ROOT`, registry `repo`, execution root, and memory root
remain the worktree, while plan/registry `repo_root` remains canonical. The
child reuses checkout, lease, slot, permit, and lineage evidence with no second
acquisition, branch action, capacity reservation, or lineage creation. Protected
registry/process/Treehouse/ticket/Git/environment evidence is reread immediately
before exactly one successful spawn. This exception provides no canonical-root
execution mode.

A clean child snapshot follows the existing path. A dirty child
snapshot requires a consume-once receipt created only by the foreground parent
through the trusted `pa_dirty_borrow_approval` Pi TUI tool. The tool displays the
complete numbered porcelain-v2 path set, requires every current path to be
classified as active-ticket produced or preserved, accepts only exact
repository-relative nonexistent planned paths (no globs), and offers explicit
**Approve preserve-and-continue** or rejection. Cancellation, non-TUI execution,
partial classification, drift, and malformed evidence create no authority.

There is no public delegation, parent-ID, lease-removal, dirty-bypass, or force
flag. The mode-0600 approval receipt is at most 65,536 bytes, bound to parent
process/registry identity, repository, ticket, branch, full HEAD, and complete
NUL-delimited status, and consumed under the repository mutex before borrower
publication. Receipt/capability/borrower tokens and raw digests are excluded from
primers, ordinary background config, registry/activity/session output, and
completion artifacts; a separate protected handoff carries the minimum runtime
secret. The child primer lists only the exact approved mutation paths. Final
scope or branch drift forces failed containment without reverting any work.

The parent remains the sole owner, its lease bytes do not change, and a live
borrower excludes siblings plus unrelated PPA builders. Parent finalization
waits no longer than the admitted child's resolved timeout plus 5,000ms cleanup
and releases only after no live borrower remains. This is a finalization observation bound, not a child runtime kill timer: a live borrower retains ownership after it expires. A borrower that outlives an
abnormal parent exit continues to block normal and forced acquisition until its
process fingerprint becomes stale. Missing, malformed, insecure, stale,
replayed, consumed, mismatched, or forbidden inherited context rejects before
spawn; wrong or ambiguous selectors do likewise. Diagnostics redact private
evidence, contain `Condition`, `Source`, `Reason`, `Correction`, and
`Resume Action`, include bounded expected/observed canonical/worktree/CWD/Git
path evidence where applicable, and are at most 2,000 JavaScript characters.
Standalone PPA `builder/implement` still requires omitted `--repo` from the exact
free authenticated linked checkout; explicit key/path and canonical-root
execution reject. Dirty registered-primary background builders still reject;
authenticated linked-worktree PPA backgrounds use the linked-worktree policy
is outside this contract, and their selector behavior is unchanged.

Configuration evidence from the dedicated dirty-direct-borrower policy ticket
does not itself prove runtime admission and must not be reported as a merged
runtime SHA. Runtime acceptance separately pins that ticket's merged `develop`
revision and exercises lifecycle, mismatch, and exactly-one-admit contention
gates; unrelated PAPC tickets are not substitutes.

**Rogue-one:** exact team selection `<adapter> deploy rogue-one` activates fixed mode `rogue-one`; no bypass flag exists. Any `--mode` is ignored with a bounded warning. The bare profile bypasses ticket, Git-status, mutation-lease, workflow-approval, and final-review admission while retaining canonical repository identity, sensitive-input and runtime/provider validation, adapter hooks/permissions, host/tool constraints, activity, and registry lifecycle. This intentionally permits concurrent and dirty-checkout mutation without PA serialization.

**Removed flags:** `--interactive` and `--direct` were removed; foreground TUI is the default. Passing either returns an error directing the user to `--background` or `--dry-run`.

**Planning budget:** For ordinary launches, pass `--timeout <seconds>` to override the selected PAPC mode, PAPC team, inherited `PA_MAX_RUNTIME`, or the 3,600-second default (in that order). Use positive whole seconds up to 9,007,199,254,740,991. The chosen value is exported to the deployment as `PA_MAX_RUNTIME` and recorded as `effective_timeout_seconds`. It does not stop Pi foreground, background, resume or evaluator deployments. Protected routes still enforce their own finite bounds.

**Examples:**
```bash
ppa deploy builder --mode implement --background
ppa deploy builder --dry-run --mode implement
ppa deploy builder --list-modes
ppa deploy builder --validate
ppa deploy builder --mode implement --ticket PAP-132 --repo pa-platform
ppa deploy builder --mode implement --ticket PAP-132 --repo pa-platform --force
ppa deploy builder --mode implement --provider deepseek --model deepseek/deepseek-v4-pro
cd /path/to/existing-linked-worktree && ppa deploy builder --mode implement --ticket PAP-195
```

### Protected Pi requirements/review-auto

This route requires one fresh background launch with an exact ticket and
**fresh durable protected launch intent/objective/one-use authorization**.
`--ticket` and `--repo` alone do not authorize a review. Before invoking PPA,
the orchestrator persists the exact ticket, branch, 40-lowercase-hex Feature SHA,
approved matrix source/raw-byte digest, durable Sinh approval comment evidence,
and unused `review-auth:` plus lowercase canonical UUIDv4. Supply the matching
guarded objective file with the seven exact authority lines documented in
[Pi operator guidance](../pi-pa.md#protected-pi-review-auto-existing-candidate-selection).
Place it outside the candidate; use LF without blank/trailing lines or whitespace
drift. There is no public checkout-path, reservation-token, or authority-bypass
flag. For an already-authorized objective, the supported canonical-root form is:

```bash
cd /home/sinh/git-repos/sinh-x/tools/pa-platform
ppa deploy requirements --mode review-auto --ticket PAP-232 --repo pa-platform --background --objective-file /absolute/private/operator-prepared-review-objective.txt
```

Before immutable planning, PPA requires exactly one canonical-repository
`materialized` ticket branch with exact base/HEAD/Feature-SHA agreement and
exactly one existing Treehouse v3.1.8 lease for `pa:pa-platform:PAP-232`. The
lease path must authenticate as a physical registered linked worktree distinct
from the canonical root. It must be on the exact branch and Feature SHA,
descended from the immutable base, with a complete zero-record staged/unstaged/
untracked snapshot. Missing, duplicate, malformed, wrong-root, dirty, or stale
evidence rejects rather than creating/switching/resetting/refreshing anything.

A token-bound read-only review reservation permits zero builder holders or one
live idle matching orchestrator. Active implement borrowers reject; every new
implement borrower is excluded while review holds the exact checkout. Selection
performs zero branch actions, Treehouse acquisition/return calls, ticket/project
writes, or builder mutation lease/slot/permit acquisitions. Execution CWD,
`PA_REPO`, `PA_WORKTREE_ROOT`, project/memory root, registry `repo`/`worktree_root`,
protected launch, every matrix cwd, and reviewer metadata use the selected
checkout; `repo_root` remains canonical. Ticket, Treehouse, reservation, physical
Git identity, branch, HEAD, and complete status are reread after planning,
immediately before protected launch, and at matrix start. Drift rejects without
repair.

PAP-223 exact matrix digest/approval, one-use claim, active-review exclusion,
explicit environment, executor order, ledger, and reviewer gates are retained.
Every admission stop is bounded to 2,000 JavaScript characters with `Condition`,
`Source`, `Reason`, `Correction`, and `Resume Action`, starting zero matrix
commands/reviewers. Matching-only verified terminal finalization preserves
candidate evidence and retains the Treehouse lease; uncertain crash custody
remains blocking for inspection. Other teams/modes, non-Pi, dry-run and resume
routes are unchanged; resume cannot substitute for a fresh protected review.

The documentation/regressions are not installed proof. PAP-232 Phase 4/AC7
remains pending one independent installed PPA protected deployment passing all
nine unchanged approved matrix commands plus matching ledger, reviewer report,
and registry/status evidence. Rogue-one is not independent review evidence.

### repository inspect / quarantine

Safely inspect or manually quarantine recoverable builder ownership evidence:

```bash
ppa repository inspect --repo pa-platform
ppa repository quarantine --repo pa-platform --expected-evidence v1-<sha256-from-inspect>
```

For live authenticated PPA linked-CWD inference, `ppa repository inspect` reports
the canonical root, exact selected worktree, read-only role and relevant owner
slot (standalone implement versus orchestrator custody). Missing selected ownership
is reported explicitly, never substituted from the canonical checkout; review
inspection does not acquire builder ownership. Explicit `--repo` continues to
inspect the registered canonical root. Inferred linked inspection performs no
ownership, lease, capacity, checkout or ticket updates.

Quarantine remains canonical-only and does not consume read-only helper authority.
Quarantine reacquires the crash-safe advisory mutex, re-reads evidence, refuses process-verified live ownership, rejects an identity mismatch, and uses a unique no-clobber destination. Do not replace this operation with a raw `mv` of the lease path.

**Adapter defaults:** An absent flat mode pair uses the selected adapter default: `ppa` uses configured `openai` / `openai/gpt-6.1-sol`, normalized to Pi's `openai-codex` / `gpt-6.1-sol`. Incompatible pairs warn on stderr and in deployment activity before fallback. See [Configuration](./configuration.md).

---

## evaluate

Launches the dedicated evaluator team in `deployment-review` mode, or records an evaluator result for a completed deployment.

**Usage:**
```
evaluate --evaluate-deployment <deploy-id> [options]
evaluate <deploy-id> [options]
```

A positional `<deploy-id>` matching `d-[a-z0-9]{6}` is shorthand for `--evaluate-deployment`.

**Options:**

| Flag | Value | Description |
|------|-------|-------------|
| `--evaluate-deployment <id>` | deploy-id | Target completed deployment to evaluate (required) |
| `--background` | — | Run detached/headless |
| `--dry-run` | — | Generate evaluator primer without invoking Pi |
| `--ticket <id>` | ticket id | Associate evaluator run with a ticket |
| `--repo <key\|path>` | repository key or exact configured path | Registered repository context for execution, evidence, and memory docs |
| `--timeout <seconds>` | int (60–7200) | Legacy planning budget; does not stop the evaluator |
| `--provider <name>` | provider | Adapter provider override |
| `--model <name>` | model | Override model |
| `--team-model <name>` | model | Deprecated warning alias for `--model` (PAP-147) |
| `--agent-model <name>` | model | Rejected; per-agent overrides are PAP-148 |
| `--record` | — | Store evaluator result for the target deployment |
| `--evaluator-deployment <id>` | deploy-id | Evaluator deployment ID for `--record` (defaults to `PA_DEPLOYMENT_ID`) |
| `--report-path <path>` | path | Evaluator report path for `--record` |
| `--overall <0-5>` | number | Overall evaluator score for `--record` |

**Metric score flags (require `--record`, values `0`–`5`):**

`--productivity`, `--quality`, `--efficiency`, `--insight`, `--human-agency`, `--evidence-grounding`, `--instruction-compliance`, `--user-fit`, `--risk-handling`, `--outcome-integrity`.

**Combinator rules:**
- `--record` only supports `--evaluate-deployment`, `--evaluator-deployment`, `--report-path`, and score flags.
- `--evaluator-deployment`, `--report-path`, and score flags require `--record`.
- `--background` and `--dry-run` are mutually exclusive.

**Validation:** Repository selection follows the same registered-project-path-only contract as `deploy`; ticket ID must match `^[A-Z][A-Z0-9]+-[0-9]+$`; provider/model names are validated against safe character sets.

**Examples:**
```bash
ppa evaluate d-abc123 --background
ppa evaluate --evaluate-deployment d-abc123 --dry-run
ppa evaluate d-abc123 --record --evaluator-deployment d-ef4567 --overall 4 --human-agency 3.5
```

**Environment:** `PA_DEPLOYMENT_ID` is used as the evaluator deployment id for `--record` when `--evaluator-deployment` is omitted.

---

## serve (start / stop / restart / serve-status)

Manage the Agent API server lifecycle. The four verbs are dispatched separately by `runCoreCommand` but share the `serve` command implementation. `serve` with a nested `stop`/`restart`/`status` first argument is also accepted (e.g. `ppa serve stop`).

**Defaults:** host `127.0.0.1`, port `9848` (constants `DEFAULT_SERVE_HOST` / `DEFAULT_SERVE_PORT`). PID file: `<dataDir>/pa-core-serve.pid` (see [Server Lifecycle](./server-lifecycle.md)).

### start

**Usage:** `serve [--port <port>] [--host <host>] [--background] [--cors] [--force] [--local-review]`

| Flag | Value | Description |
|------|-------|-------------|
| `--port <port>` | int 1–65535 | Listen port (default 9848) |
| `--host <host>` | host | Bind host (default `127.0.0.1`) |
| `--background` | — | Detach; write PID file |
| `--cors` | — | Enable CORS middleware |
| `--force` | — | Kill an existing instance using the same port |

### restart

**Usage:** `restart [--port <port>] [--host <host>] [--background] [--cors] [--local-review]`

Supports the same flags as `start`. `--force` is accepted but ignored — `restart` always stops any existing instance first, then starts (equivalent to `stop` + `start`). The usage line omits `--force` because it has no effect.

### stop

**Usage:** `stop [--port <port>] [--host <host>]`

Only `--host` and `--port` are accepted (other flags return an error). Kills the PID recorded in the PID file and removes it.

### serve-status

**Usage:** `serve-status [--port <port>] [--host <host>]`

Only `--host` and `--port` are accepted. Prints whether the server is running and the recorded PID/port.


**Examples:**
```bash
ppa serve
ppa serve --background --cors
ppa serve --port 9000 --host 0.0.0.0
ppa stop
ppa restart
ppa serve-status
```


---

## schedule

Schedule a recurring deployment timer via systemd user timers. Also creates the paired `.service` unit.

**Usage:** `schedule <spec> [repeat] [times...] [options]`

**Positional:**
- `<spec>` — Schedule spec. Forms:
  - `<team>` — deploy a team (e.g. `builder`)
  - `<team>:<mode>` — deploy a team in a mode (e.g. `builder:implement`)
  - `daily:<plan|progress|end>` — daily planner lifecycle
  - `signal:collect` — signal collection (special-cased to every 2 hours)
- `[repeat]` — `hourly` | `daily` | `weekly` | `monthly` (default: `daily`)
- `[times...]` — trigger times in `HH:MM` (default: `09:00`)

**Options:**

| Flag | Value | Description |
|------|-------|-------------|
| `--time <HH:MM>` | time | Trigger time(s), repeatable |
| `--repeat <hourly\|daily\|weekly\|monthly>` | enum | Repeat frequency (default: `daily`); also accepted as the second positional argument |
| `--command <path>` | path | Override the pa command path |
| `--dry-run` | — | Print what would be done without executing |

**Calendar mapping:** `daily` → `*-*-* HH:MM:00`; `weekly` → `Mon *-*-* HH:MM:00`; `monthly` → `*-*-01 HH:MM:00`; `hourly` → `hourly`. `signal:collect` ignores times and runs every 2 hours.

**Command resolution:** `PA_COMMAND` → `PA_CORE_BIN` → `PA_BIN/pa` → `pa-core`.

**Examples:**
```bash
ppa schedule builder daily 09:00
ppa schedule daily:plan daily --time 08:00
ppa schedule builder:implement daily --time 06:00 --time 18:00
ppa schedule builder --dry-run
```

**Environment:** `PA_COMMAND`, `PA_CORE_BIN`, `PA_BIN`, `XDG_CONFIG_HOME` (systemd user dir).

---

## remove-timer

Remove a scheduled systemd timer and its paired service unit.

**Usage:** `remove-timer <name> [options]`

**Positional:**
- `<name>` — Timer name, with or without the `pa-` prefix (auto-prefixed).

**Options:**

| Flag | Description |
|------|-------------|
| `--dry-run` | Print what would be done without executing |
| `--yes` | Confirm removal (required for actual removal) |

Non-dry-run removal requires `--yes`. Stops and disables the timer, removes the `.timer` and `.service` files, and reloads the systemd daemon.

**Examples:**
```bash
ppa remove-timer builder --dry-run
ppa remove-timer pa-builder --yes
```

---

## board

Display the project board with ticket columns. CWD-aware: defaults to the current repo's project when inside a registered repo.

**Usage:** `board [options]`

**Options:**

| Flag | Value | Description |
|------|-------|-------------|
| `--project <name>` | project key | Show board for a specific project |
| `--assignee <name>` | assignee | Filter tickets by assignee |
| `--all` | — | Show all tickets across all projects, including backlog and archived |
| `--include-archived` | — | Show archived tickets alongside non-archived (keeps current project scope) |

**Project resolution:** `--all` disables project scoping; `--project` resolves via `repos.yaml` (exact key, prefix, or path basename); otherwise CWD is detected. Live authenticated PPA linked-CWD inference uses the canonical registered project after an immediate evidence reread, without migrating/initializing the registry. Missing or invalid linked deployment evidence rejects; it never falls back to another project. Explicit `--all`/`--project` remain neutral data selections and grant no checkout authority. Outside a registered repo, use one of those explicit selectors.

**Default exclude tags:** `backlog` and `archived` (unless `--all` or `--include-archived`). Ticket types `fyi` and `work-report` are always excluded from the board view.

Within each status group, tickets are sorted by natural ascending ticket ID.

**Color:** Enabled when stdout is a TTY and `NO_COLOR` is unset.

**Examples:**
```bash
ppa board
ppa board --project pa-platform
ppa board --assignee sinh
ppa board --all
ppa board --include-archived
```

---

## branch

Manage feature branches in the exact registered checkout. Subcommands: `create`, `validate`.

### branch create

**Usage:** `branch create <ticket-id>... --topic <slug>`

Creates and checks out a feature branch from `develop` (or `origin/develop`) using the configured `featureBranchPattern` (default `feature/<ticket>-<topic>`).

**Arguments:**
- `<ticket-id>...` — one or more ticket IDs (warns if a ticket is not found; required)
- `--topic <slug>` — kebab-case topic (required)

**Behavior:** Resolves the exact configured repository root from CWD; builds the branch name from the repository's pattern; refuses if the branch already exists; then creates and checks out the branch from the configured development branch (fetching its origin ref when the local branch is absent). Orchestration invokes this command only for the branch gate's clean, origin-equal development-branch outcome.

### branch validate

**Usage:** `branch validate`

Validates the current branch against the configured branch pattern. Live protected PPA orchestrator, parented/standalone implement, worker consistency-only and review-auto helpers authenticate and immediately reread their role-specific evidence, then read the **admitted worktreeRoot** branch, not the canonical repoRoot branch. Canonical-root naming behavior is unchanged: exit 0 if conforming; base (`main`/`develop`) and nonconforming branches warn and still exit 0. Actual authentication or command failure exits nonzero. Environment-only or unauthenticated standalone linked calls reject; `branch create` remain canonical-only.

PPA helper failures distinguish `helper-incompatible`, `authority-rejected` and
`command-unavailable`, with a bounded five-field diagnostic (Condition, Source,
Reason, Correction, Resume Action). Implementation launch state is explicitly
`launched`, `not-launched` or `unknown`; helpers without launch evidence report
`unknown`. Shell exit 127 from a missing `file` diagnostic is separate from helper
path rejection. Neither cancels feature tickets, revokes approvals, restarts a
deployment or returns its checkout. Session task cancellation is not feature
cancellation. Genuine authority failures and required matrix failures remain
blocking. See [PPA helper workflow and role boundaries](../pi-pa.md#authenticated-read-only-helpers).

**Examples:**
```bash
ppa branch create PAP-132 --topic api-documentation
ppa branch create PAP-132 PAP-133 --topic refactor
ppa branch validate
```

PA does not lock the repository, sandbox repository writes, restore the prior
checkout, or delete branches during terminal handling. The orchestration branch
gate proceeds on the exact ticket branch; creates or checks out only that branch
from clean, origin-equal `develop`; and stops unchanged from every other state.

---

## teams

List agent teams and their status, or show details for a specific team.

**Usage:** `teams [name] [options]`

**Positional:**
- `[name]` — team name; when omitted, lists all teams.

**Options:**

| Flag | Description |
|------|-------------|
| `--all` | Include backlog and archived tickets in the board |
| `--json` | Output as JSON |

**Detail view (with name):** Prints the team's board (with running deployments) and runtime status. **List view (no name):** Prints a table of teams with model, per-column ticket counts, and most recent running deployment.

**Examples:**
```bash
ppa teams
ppa teams builder
ppa teams --all
ppa teams --json
```

---

## registry

Manage the deployment registry. Subcommands: `list`, `show`, `complete`, `update` (alias `amend`), `search`, `analytics`, `clean`, `sweep`.

### registry list

**Usage:** `registry list [options]`

| Flag | Value | Description |
|------|-------|-------------|
| `--json` | — | Output as JSON |
| `--team <name>` | team | Filter by team |
| `--status <status>` | status | Filter by status: `running`, `success`, `partial`, `failed`, `crashed`, `dead`, `unknown` |
| `--ticket <id>` | ticket ID | Filter by the projected current ticket association |
| `--since <date>` | ISO 8601 | Filter by start date |
| `--limit <n>` | positive int | Limit results (default 20) |

### registry show

**Usage:** `registry show <deploy-id> [--json]`

Shows details and event count for a deployment. Text output labels the immutable launch ticket and projected current ticket separately. Admitted review detail additionally shows the exact Review Candidate/Review Branch/Review Lease lines described under [status](#default-single-deployment-detail); optional `review_checkout` survives terminal projection and is absent for legacy/non-review rows. `--json` outputs the deployment record plus `launch_ticket_id` and `current_ticket_id`; `ticket_id` remains the projected current association.

### registry complete

**Usage:** `registry complete <deploy-id> [options]`

Writes a `completed` registry event with a final status.

| Flag | Value | Description |
|------|-------|-------------|
| `--status <status>` | `success` \| `partial` \| `failed` | Completion status (required) |
| `--summary <text>` | string | Summary of results |
| `--log-file <path>` | path | Path to log file |
| `--fallback` | — | Skip if a terminal event already exists |
| `--rating-* <n>` | 0–5 | Rating values (see below) |

**Rating flags:** `--rating-source` (`agent` \| `system` \| `user`, defaults to `agent`), `--rating-overall`, `--rating-productivity`, `--rating-quality`, `--rating-efficiency`, `--rating-insight` (each 0–5).

### registry update

**Usage:** `registry update <deploy-id> [options]`

Appends an `updated` registry event for metadata, or atomically compares and sets the projected current ticket through the shared association operation. `amend` is a deprecated metadata-only alias (prints a warning). Requires at least one metadata field or all four association flags.

| Flag | Value | Description |
|------|-------|-------------|
| `--status <status>` | `success` \| `partial` \| `failed` | Update status |
| `--summary <text>` | string | Update summary |
| `--log-file <path>` | path | Update log file path |
| `--note <text>` | string | Add a note |
| `--rating-* <n>` | 0–5 | Rating values (same set as `complete`) |
| `--ticket <id>` | ticket ID | Existing same-project ticket to associate |
| `--expected-ticket <id\|none>` | ticket ID or literal `none` | Required compare-and-set expectation; use `none` only for a ticketless deployment |
| `--actor <name>` | 1–128 UTF-16 code units after trimming | Required audit actor |
| `--reason <text>` | 1–1,000 UTF-16 code units after trimming | Required audit reason |

The four association flags must be supplied together and cannot be mixed with status, summary, log-file, note, or rating updates. A successful attach or correction prints verified previous, requested, and current ticket values plus the normalized actor/reason and whether a write occurred. Rejected operations append no association event and do not change the projection.

### registry search

**Usage:** `registry search <query> [--limit <n>]`

Full-text search across deployment IDs, teams, summaries, notes, and objectives. `<query>` cannot be empty. `--limit` defaults to 20.

### registry analytics

**Usage:** `registry analytics [options]`

| Flag | Value | Description |
|------|-------|-------------|
| `--view <name>` | `daily` \| `teams` \| `ratings` | View type (default: all) |
| `--team <name>` | team | Filter by team |
| `--since <date>` | ISO 8601 | Filter by start date |

**Views:** `daily` (deployments per day with success counts), `teams` (team activity), `ratings` (self + evaluator rating trends with human-agency metric).

### registry clean

**Usage:** `registry clean [options]`

Find and optionally mark orphaned running deployments as crashed.

| Flag | Value | Description |
|------|-------|-------------|
| `--mark-dead` | — | Actually mark orphans as `crashed` (dry-run by default) |
| `--dry-run` | — | Explicit dry-run (default behavior) |
| `--threshold <hours>` | positive number | Age threshold in hours (default 6) |

### registry sweep

**Usage:** `registry sweep [--fix] [--dry-run]`

Bulk sweep excludes Codex. A standalone PA owner can use
`pa registry sweep --codex <deploy-id> --fix` for a verified abandoned
Codex launch. This checks exclusive ownership and child absence and records
a crash for that ID only. Missing evidence blocks recovery.

Resolve other orphaned `running` deployments with no live PID by writing fallback `completed` (status `partial`) markers. `--fix` writes; without it, dry-run only.

**Examples:**
```bash
ppa registry list --team builder --status running
ppa registry list --ticket PAP-225
ppa registry show d-abc123 --json
ppa registry complete d-abc123 --status success --summary "Done"
ppa registry complete d-abc123 --status partial --fallback
ppa registry update d-abc123 --note "Follow-up needed"
ppa registry update d-abc123 --ticket PAP-225 --expected-ticket none --actor sinh --reason "Ticket established"
ppa registry search failed --limit 10
ppa registry analytics --view ratings
ppa registry clean --threshold 12 --mark-dead
ppa registry sweep --fix
```

---

## ticket

Manage tickets. Subcommands: `list`, `show`, `create`, `update`, `comment`, `attach`, `move`, `delete`, `archive`, `unarchive`, `check-refs`, `subticket`.

### ticket list

**Usage:** `ticket list [options]`

| Flag | Value | Description |
|------|-------|-------------|
| `--project <key>` | project | Filter by project key |
| `--status <status>` | status | Filter by status: `idea`, `requirement-review`, `pending-approval`, `pending-implementation`, `implementing`, `review-uat`, `done`, `rejected`, `cancelled` |
| `--assignee <name>` | assignee | Filter by assignee |
| `--priority <priority>` | priority | Filter by priority: `low`, `medium`, `high`, `critical` |
| `--type <type>` | type | Filter by type: `feature`, `bug`, `task`, `review-request`, `work-report`, `fyi`, `idea`, `question` |
| `--search <text>` | text | Full-text search across title and summary |
| `--tags <csv>` | csv | Comma-separated tags to match (ticket must include all) |
| `--exclude-tags <csv>` | csv | Comma-separated tags to exclude |
| `--all` | — | Include terminal, archived, and backlog tickets while retaining explicit filters |
| `--archived` | — | Show only tickets tagged `archived` (composable) |
| `--json` | — | Output as JSON |

Without `--all` or `--archived`, ticket lists include only active, non-archived, non-backlog tickets. `--all` removes those default exclusions but still composes with explicit project, status, assignee, priority, type, tag, and search filters.

### ticket show

**Usage:** `ticket show <id> [--json]`

### ticket create

**Usage:** `ticket create [options]`

**Required flags:** `--title`, `--type`, `--priority`, `--estimate`, `--assignee`.

| Flag | Value | Description |
|------|-------|-------------|
| `--project <key>` | project | Project key (optional inside a registered repo) |
| `--title <text>` | string | Ticket title (required) |
| `--type <type>` | type | Ticket type (required) |
| `--priority <priority>` | priority | Priority (required) |
| `--estimate <size>` | `XS`\|`S`\|`M`\|`L`\|`XL` | Estimate (required) |
| `--assignee <name>` | assignee | Assignee (required) |
| `--summary <text>` | string | Summary |
| `--description <text>` | string | Description |
| `--status <status>` | status | Initial status (default `idea`) |
| `--from <text>` | string | From context |
| `--to <text>` | string | To context |
| `--tags <csv>` | csv | Tags |
| `--doc-ref <type:path>` | doc ref | Add a doc_ref (primary) |
| `--actor <name>` | actor | Actor name for history (default `pa-core`) |

### ticket update

**Usage:** `ticket update <id> [options]`

| Flag | Value | Description |
|------|-------|-------------|
| `--status <status>` | status | New status |
| `--assignee <name>` | assignee | New assignee |
| `--priority <p>` | priority | Priority |
| `--tags <csv>` | csv | Comma-separated tags (replaces existing) |
| `--blocked-by <csv>` | csv | Comma-separated blocked-by ticket ids |
| `--estimate <size>` | estimate | Estimate (`XS`–`XL`) |
| `--title <text>` | string | New title |
| `--summary <text>` | string | New summary |
| `--description <text>` | string | New description |
| `--doc-ref <type:path>` | doc ref | Add a doc_ref (optionally with `--doc-ref-primary`) |
| `--doc-ref-primary` | — | Mark the added doc_ref as primary |
| `--remove-doc-ref <path>` | path | Remove a doc_ref by path |
| `--linked-branch <repo\|branch>` | pipe-sep | Record planned intent or refresh authenticated materialized branch evidence |
| `--remove-linked-branch <selector>` | selector | Remove by bare repository key (`repo`) or exact selector (`repo:branch`) |
| `--linked-commit <repo\|sha\|msg\|author\|ts>` | pipe-sep | Add a linked commit |
| `--remove-linked-commit <sha>` | sha | Remove a linked commit by sha |
| `--archive` | — | Archive the ticket (requires terminal status) |
| `--actor <name>` | actor | Actor name for history |

A bare `--remove-linked-branch repo` selector removes the repository's single normalized planned or materialized record. It is idempotent when no record exists and fails without mutation when multiple records make the selector ambiguous. Use `repo:branch` to preserve exact-record selection. Removal may be combined with `--linked-branch repo|branch` for an atomic replacement. The command reports success only after the shared ticket store verifies a disk-backed read; a readback mismatch restores the prior ticket and emits no linked-branch mutation audit.

### ticket comment

**Usage:** `ticket comment <id> --author <name> (--content <text> | --content-file <path>)`

`--author` is required. Exactly one of `--content` or `--content-file` is required.

### ticket attach

**Usage:** `ticket attach <id> --file <path> [--actor <name>]`

Attaches a file as a doc_ref. `--file` is required; `--actor` defaults to `pa-core`.

### ticket move

**Usage:** `ticket move <id> --project <name> [--actor <name>]`

Moves a ticket to another project (its ID may change). `--project` is required.

### ticket delete

**Usage:** `ticket delete <id> [--force] [--yes] [--actor <name>]`

Soft-delete by default (sets status to `cancelled`). `--force` performs a hard-delete and requires `--yes` in non-interactive mode.

### ticket archive

**Usage:** `ticket archive <id> [--actor <name>]`

Adds the `archived` tag. Only terminal-status tickets (`done`, `rejected`, `cancelled`) can be archived; otherwise returns an error.

### ticket unarchive

**Usage:** `ticket unarchive <id> [--actor <name>]`

Removes the `archived` tag. No-op if not archived.

### ticket check-refs

**Usage:** `ticket check-refs --project <name>`

Checks all `doc_refs` for tickets in a project and reports orphaned paths (URL refs are skipped). `--project` is required. Returns exit 1 if any orphans are found.

### ticket subticket

**Usage:** `ticket subticket <subcommand> <parent-id> [sub-id] [options]`

Subcommands: `create`, `list`, `update`, `complete`.

#### subticket create

**Usage:** `ticket subticket create <parent-id> --title <text> [--summary <text>] [--assignee <name>] [--priority <p>] [--estimate <size>] [--actor <name>]`

`--title` is required. Priority defaults to `medium`; estimate defaults to `S`.

#### subticket list

**Usage:** `ticket subticket list <parent-id>`

Lists sub-tickets (id, status, priority, title) and a count.

#### subticket update

**Usage:** `ticket subticket update <parent-id> <sub-id> [options]`

Options: `--status`, `--assignee`, `--title`, `--summary`, `--priority`, `--estimate`, `--actor`.

#### subticket complete

**Usage:** `ticket subticket complete <parent-id> <sub-id>`

Marks a sub-ticket as `done`.

**Examples:**
```bash
ppa ticket list --project pa-platform --status implementing
ppa ticket list --all --status done
ppa ticket show PAP-132
ppa ticket create --project pa --title "Fix bug" --type bug --priority high --estimate S --assignee sinh
ppa ticket update PAP-132 --status implementing --assignee builder/team-manager
ppa ticket update PAP-132 --doc-ref "requirements:agent-teams/builder/req.md"
ppa ticket comment PAP-132 --author sinh --content "Looks good"
ppa ticket attach PAP-132 --file ./report.md
ppa ticket move PAP-132 --project other-project
ppa ticket delete PAP-132 --force --yes
ppa ticket archive PAP-132
ppa ticket check-refs --project pa-platform
ppa ticket subticket create PAP-120 --title "Sub task"
ppa ticket subticket list PAP-120
ppa ticket subticket complete PAP-120 ST-001
```

---

## bulletin

Manage bulletins for team notification and blocking. Subcommands: `list`, `create`, `resolve`.

### bulletin list

**Usage:** `bulletin list [--json]`

Lists active bulletins.

### bulletin create

**Usage:** `bulletin create --title <text> --block <teams> [--except <teams>] [--message <text>]`

| Flag | Value | Description |
|------|-------|-------------|
| `--title <text>` | string | Bulletin title (required) |
| `--block <teams>` | `all` or csv | Teams to block (required) |
| `--except <teams>` | csv | Teams to exclude from the block |
| `--message <text>` | string | Bulletin body message |

### bulletin resolve

**Usage:** `bulletin resolve <id>`

Deactivates an active bulletin by its ID (e.g. `b-001`).

**Examples:**
```bash
ppa bulletin list
ppa bulletin create --title "Maintenance" --block all --message "System down"
ppa bulletin create --title "Docs" --block builder,requirements --except maintenance
ppa bulletin resolve b-001
```

---

## health

Show system health report with scores and findings by category.

**Usage:** `health [category] [options]`

**Positional:**
- `[category]` — one of: `deployments`, `agents`, `tickets`, `compliance`, `schedules`, `infrastructure`.

**Options:**

| Flag | Value | Description |
|------|-------|-------------|
| `--days <n>` | positive int | Number of days to analyze |
| `--since <iso>` | ISO date | Start analysis from this date |
| `--json` | — | Output as JSON |
| `--primer-summary` | — | Output a compact primer-ready summary |
| `--history` | — | Show recent health snapshot history |

**Hidden flag:** `--save` persists the generated report as a health snapshot.

**Output:** Default prints overall score (`<score>/100 <label>`) and per-category scores/finding counts. `--history` lists recent snapshots (timestamp, overall score, category scores). Score labels (`healthy`/`warning`/`unhealthy`) and category weights are configurable via `health.yaml` (see [Configuration](./configuration.md)).

**Examples:**
```bash
ppa health
ppa health deployments
ppa health --days 14
ppa health --since 2026-06-01
ppa health --json
ppa health --history
```

---

## trash

Manage soft-deleted files. Subcommands: `list`, `move`, `show`, `restore`, `purge`. Trashed items are retained for 30 days by default.

### trash list

**Usage:** `trash list [options]`

| Flag | Value | Description |
|------|-------|-------------|
| `--status <status>` | status | Filter by status |
| `--type <type>` | type | Filter by file type: `skill`, `team`, `objective`, `mode`, `other` |
| `--search <query>` | query | Search by keyword |
| `--json` | — | Output as JSON |

### trash move

**Usage:** `trash move <path> --reason <text> --yes [--actor <name>] [--type <type>]`

Soft-delete a file or directory. `--reason` and `--yes` are required.

### trash show

**Usage:** `trash show <id> [--json]`

### trash restore

**Usage:** `trash restore <id> [--force]`

Restores to the original location; `--force` overwrites existing files.

### trash purge

**Usage:** `trash purge [--days <n>] [--dry-run]`

Permanently purges entries older than `--days` (default 30). `--dry-run` previews.

**Examples:**
```bash
ppa trash list --type file --json
ppa trash move ./temp.log --reason "Cleanup" --yes
ppa trash show t-001
ppa trash restore t-001 --force
ppa trash purge --days 30 --dry-run
```

---

## codectx

Manage code context graphs. Subcommands: `analyze`, `refresh`, `summary`, `status`, `query`, `exists`.

### codectx analyze / refresh

**Usage:** `codectx analyze [repo-path]` / `codectx refresh [repo-path]`

Analyzes a repository (defaults to CWD), saves the graph, and prints a summary. `refresh` is an alias that prints "Refreshed" instead of "Analyzed".

### codectx summary

**Usage:** `codectx summary [repo]`

Prints the stored graph summary for `repo` (defaults to CWD). Errors if no graph exists.

### codectx status

**Usage:** `codectx status [repo]`

Prints whether a graph exists, its generation timestamp, node count, and edge count. Returns exit 1 if no graph exists.

### codectx query

**Usage:**
```
codectx query <repo> <type> [target]
codectx query <type> <target> <repo>   # legacy order
```

`<type>` is one of: `exports`, `file`, `function` (alias `fn`), `class`.

- `exports` — list all exports (no target needed).
- `file <path>`, `function <name>`, `class <name>` — requires `<target>`.

The legacy argument order (`<type> <target> <repo>`) is auto-detected when the first arg matches a known query type.

### codectx exists

**Usage:** `codectx exists [repo]`

Prints `yes`/`no` and returns exit 0/1.

**Examples:**
```bash
ppa codectx analyze ./pa-platform
ppa codectx summary ./pa-platform
ppa codectx status ./pa-platform
ppa codectx query ./pa-platform exports
ppa codectx query ./pa-platform function main
ppa codectx query ./pa-platform class TicketStore
ppa codectx exists ./pa-platform
```

---

## timers

List active systemd timers for scheduled deployments.

**Usage:** `timers [--json]`

Reads systemd user timers and prints their names/next triggers. `--json` outputs JSON.

**Examples:**
```bash
ppa timers
ppa timers --json
```

---

## signal

Manage Signal note-to-self collection. Subcommand: `collect`.

### signal collect

**Usage:** `signal collect [options]`

| Flag | Value | Description |
|------|-------|-------------|
| `--dry-run` | — | Show what would be extracted without writing |
| `--skip-route` | — | Extract notes but skip routing |
| `--reprocess` | — | Reprocess existing raw notes (clears previous routed entries unless `--dry-run`) |
| `--conversation-id <id>` | conversation id | Override the Note to Self conversation |

**Behavior:** Reads collector state, finds the Note to Self conversation (or uses the override), extracts new messages since the last run, writes raw note files, and routes them (unless `--skip-route`). `--reprocess` re-routes existing raw notes.

**Examples:**
```bash
ppa signal collect
ppa signal collect --dry-run
ppa signal collect --skip-route
ppa signal collect --reprocess
ppa signal collect --conversation-id <id>
```

---

## semantic

Semantic briefing and search over indexed knowledge sources. Subcommands: `rebuild`, `refresh`, `query`, `briefing`.

### semantic rebuild / refresh

**Usage:** `semantic rebuild` / `semantic refresh`

Rebuilds the semantic candidate index and prints source counts by type. `refresh` is an alias.

### semantic query

**Usage:** `semantic query <query> [--top-k=<n>]`

Queries semantic candidates (reflections + system). `--top-k` defaults to 5; must be a positive number.

### semantic briefing

**Usage:** `semantic briefing <query>`

Generates and renders a semantic briefing bundle for `<query>` (top 5), then prints the write-guard status (allowed, or blocked with a reason referencing safe keywords: `ticket`, `doc`, `status`, `branch`, `registry`, `doc-ref`).

**Examples:**
```bash
ppa semantic rebuild
ppa semantic query "deploy workflow" --top-k=10
ppa semantic briefing "startup context refresh"
```

---

## repos

List registered repositories. Subcommand: `list`.

### repos list

**Usage:** `repos list [--json]`

Lists repositories from `repos.yaml` (name, path, prefix, branch config). `--json` outputs JSON.

**Examples:**
```bash
ppa repos list
ppa repos list --json
```

---

## usage

Read-only daily rollup of model usage from sessions saved on this machine by Pi and Claude Code, whether they were started plainly or through `pa run`. Available on `pa`, `cpa` and `ppa` with identical output. Subcommand: `daily`.

### facts scan and facts dashboard

`cpa facts scan [--date YYYY-MM-DD] [--json]` saves daily activity, usage, disk and layout facts and rebuilds an offline dashboard. `cpa facts dashboard` regenerates the page from existing files. `cpa schedule facts:scan --dry-run` previews the daily timer. See [Daily ai-usage facts](../daily-facts.md) for date boundaries, coverage, output locations and seed configuration.

### facts ensure and facts status

`pa facts ensure --date YYYY-MM-DD --json` refreshes today's ICT summary on each invocation and gathers missing or early past summaries when eligible. Completed past summaries are reused. Compact summaries are private files under `statistics/daily-facts/dashboard/` in the configured ai-usage home.

`pa facts status --date YYYY-MM-DD --json` independently checks the saved state without collecting or writing. After a prior writer exits, an operator with existing write access can use `pa facts ensure --date YYYY-MM-DD --json --reconcile-only` to check current storage durability. That check performs no collection or creation. See [Daily ai-usage facts](../daily-facts.md).

### usage daily

**Usage:** `usage daily [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--timezone <IANA name>] [--runtime <pi|claudecode|codex|all>] [--pi-session-dir <dir>] [--claude-projects-dir <dir>] [--codex-session-dir <dir>]`

Prints one row per local date, runtime and model: input, output, cache create, cache read, total tokens and `USD (est.)`, with day totals and a range total. It changes no file, uses no network and starts no process; it prints only numbers, dates and bounded model names, never transcript text or full paths.

| Option | Default | Meaning |
|--------|---------|---------|
| `--since`, `--until` | the 7 days ending today | Inclusive local dates |
| `--timezone` | this machine's timezone | Timezone that defines each day |
| `--runtime` | `all` | Which saved sessions to read. On `pa` this flag belongs to `usage` and does not pick a launcher |
| `--pi-session-dir` | `$PI_CODING_AGENT_SESSION_DIR`, else `$PI_CODING_AGENT_DIR/sessions`, else `~/.pi/agent/sessions` | Pi sessions folder |
| `--claude-projects-dir` | `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects` | Claude Code projects folder |
| `--codex-session-dir` | `$CODEX_HOME/sessions`, else `~/.codex/sessions` | Codex rollout folder |

How to read the result:

- **Codex.** Use `pa usage daily --runtime codex` to read only Codex sessions. The default `all` includes Codex. Each saved `token_usage_record` counts once per thread and response ID across files. Input includes cached tokens and output includes reasoning tokens. The report ignores cumulative totals when adding calls. It flags missing IDs, conflicting copies and history with only summaries. Codex costs are unavailable.
- **Counting.** Each model call is counted once. Claude Code writes one transcript line per content block, so lines are grouped by message id and request id, across files. A Pi entry copied by a fork is counted once when the fork's session header proves the lineage; an identical entry in an unrelated file is set aside and reported as a possible duplicate.
- **USD is an estimate, not a charge or subscription cost.** Pi rows use the cost Pi stored. Claude Code rows use the bundled list-price table `packages/pa-core/src/usage/claude-prices.json`, whose date is printed in the header. A call that cannot be priced (model not in the table, non-standard speed or tier, cache write without a 5-minute/1-hour split, or a Pi call with no stored cost) keeps its tokens and makes the USD `(partial)`; a row with no priced call shows `unavailable`, never `$0`.
- **Sources.** One line per runtime says how many calls were counted and the saved history range, or that the runtime is `unavailable` (folder missing or unreadable), `incomplete` (unreadable lines, cut-off files, a read limit), or has `no recorded usage in this date range`. These are different states; a missing day is never shown as zero.
- **Exit code.** `0` when a report was printed, including when one runtime is unavailable. `1` for invalid options (checked before anything is read) or when no requested sessions folder could be read.

**Examples:**
```bash
cpa usage daily
pa usage daily --since 2026-12-09 --until 2026-12-12
ppa usage daily --runtime pi --timezone Asia/Ho_Chi_Minh
```

---

## Subcommand Count Summary

| Command | Subcommand count | Subcommands |
|---------|------------------|-------------|
| status | 0 (flag-driven sub-views) | — |
| deploy | 0 (flag-driven modes) | — |
| evaluate | 0 (flag-driven) | — |
| serve | 4 actions | start, stop, restart, status |
| schedule | 0 (flag-driven) | — |
| remove-timer | 0 (flag-driven) | — |
| board | 0 (flag-driven) | — |
| branch | 2 | create, validate |
| teams | 0 (flag-driven) | — |
| registry | 8 (+1 alias) | list, show, complete, update (alias amend), search, analytics, clean, sweep |
| ticket | 12 (incl. subticket) | list, show, create, update, comment, attach, move, delete, archive, unarchive, check-refs, subticket |
| ticket subticket | 4 | create, list, update, complete |
| bulletin | 3 | list, create, resolve |
| health | 0 (flag-driven) | — |
| trash | 5 | list, move, show, restore, purge |
| codectx | 6 | analyze, refresh, summary, status, query, exists |
| timers | 0 (flag-driven) | — |
| signal | 1 | collect |
| semantic | 4 | rebuild, refresh, query, briefing |
| repos | 1 | list |
| **Total** | **46** (50 counting `ticket subticket` sub-subcommands) | |

All commands and flags above are derived from `packages/pa-core/src/cli/commands/` and `packages/pa-core/src/cli/core-command.ts`. The `ppa` binary delegates to `runCoreCommand` with its Pi hooks; adapter-specific provider/model defaults and mappings are documented under [deploy](#deploy) and in [Configuration](./configuration.md).
