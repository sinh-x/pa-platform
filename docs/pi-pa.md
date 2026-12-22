# Pi Integration

The Nix package installs `ppa` and the PA extensions. Install Pi separately.
For both managed and tracked sessions, PA starts `pi` from the launch
environment’s `PATH` by default. The `default`, `pa-platform`, and `ppa`
outputs, the overlay and `lib.mkPaPlatform` use the same launch path.
There is no private Pi executable or special Pi package input.

```bash
command -v pi
pi --version
ppa pi preflight
```

Run these commands in the shell or service environment that starts PA.
The adapter accepts Pi 0.84.4 or later. The packaged SQLite binding for
Pi requires a compatible Node 24 runtime. Preflight checks the executable
and the binding without starting a session. PA's coordinator and PTY
use their own Node 22 runtime. You can still use `ppa registry list` and
`ppa --help` without Pi.

## Setup

Register the trusted `pi-pa` extension and the live `pa-platform-config` checkout in Pi's package settings:

```bash
ppa pi setup                 # user-global: ~/.pi/agent/settings.json
ppa pi setup --local         # project-local: .pi/settings.json
ppa pi status
ppa pi remove                # remove only the two PA package entries
```

Setup checks the system Pi version before offering to change settings. Use `ppa pi preflight` to check the native binding. It is confirmation-gated and idempotent; a failed check or declined prompt leaves settings unchanged. `status` and `remove` inspect or update the registration without starting Pi. `--local` changes only the current project's settings. It owns exactly two package entries: the installed `pi-pa` package and the resolved PA config package. Enabled editor plugins are bundled inside `pi-pa`; they are not separate package entries. Existing unrelated settings and packages are preserved, and `ppa pi remove` removes only the two PA-owned entries. The configured package sources are shown by `ppa pi status`; the extension source is the installed `pi-pa` package and the config source is `PA_PLATFORM_CONFIG_DIR`, `PA_PLATFORM_HOME`, or the current directory.

Both ordinary sessions configured this way and managed deployments load the same trusted `pi-pa` entrypoint, so both receive the PA modules and the editors selected in the installed build. Ordinary Pi sessions can still discover other packages and extensions according to Pi's normal rules.

After editing skills or package metadata in the config checkout, run `/reload` in an active Pi session. New ordinary sessions discover the current files without reinstalling the packages.

## Tracked sessions: `ppa run` (PAP-419)

`ppa run` starts the `pi` on your PATH in the current directory, records the session in the PA registry and shares the selected team instructions and skills. Its tracking extension checks each tool's command and declared paths against PA's shared safety rules. It adds no managed admission, leases or isolation. See [Tracked sessions](cpa-claude-code-runtime.md#tracked-sessions-cpa-run-pap-419) for shared options. Set `PA_PPA_PI_BIN` to use a different Pi executable. To start in a ticket checkout, pass `--ticket <id> --ticket-worktree`; see [Treehouse worktree selection](cpa-claude-code-runtime.md#start-in-a-tickets-worktree).

The thin launch adds a session utilities extension. Its `todo` tool tracks tasks on Pi's active session branch: ask Pi to add, update, or list tasks. A tracked `ppa run` also saves each task result to the deployment, so `ppa status <id>` shows the task list during and after the session (PAP-423). Plain Pi, without a PA deployment, saves nothing. Its `question` tool asks for input in the terminal UI and returns `ui_unavailable` when there is no terminal UI. The compact footer and **Alt+I** (`/pa-context`) show session task progress and read verified PA information when available; they cannot change ticket associations. **Alt+G** (`/pa-git-context`) remembers the chosen Git reference for the session without writing project settings.

Tracked Pi also adds read-only `pa_bulletin`, `pa_registry`, and `pa_status`, plus `pa_ticket` for ordinary ticket reads, inspection, idea creation, comments, and status changes. Local edits use the same ticket owner as ordinary PPA administration, with its integrity and version checks; they do not carry managed caller or approval authority. `pa_ticket` `document` (PAP-435) preflights, adds, lists and resolves ordinary non-primary links for the session's own saved report or analysis package. The caller is proven from the registry (a running `ppa-run/v1 track-only` Pi start) and real process lineage to the registered Pi PID, never from tool input. Add accepts only the session's own artifacts and only the ticket the registry currently associates with the session, and it rechecks that under the ticket lock. Remove and replace are not offered. Protected ticket intake, branch observation and protected web reading retain their native access rules and are not added. **Alt+A** (`/pa-agent-context`) opens the existing read-only session panel. The default PA package enables Vim editing. Set `PA_RUN_EDITORS=0` to skip bundled editors for a tracked launch, or `PA_RUN_EDITORS=1` to load all editors selected in your PA build.

Pi still loads extensions from your own profile. If your profile already loads full `pi-pa` or equivalent tools and panels, set `PA_RUN_UTILITIES=0` to omit the bundle and avoid duplicates; tracking and per-call safety stay on. `PA_RUN_TOOLS=0` omits the local PA tools without removing Todo or Question. `PA_RUN_CONTEXT=0` omits just the bundled views. The bundle adds no tool-call interception and does not disable profile extensions.

For plain `pi`, add the absolute path to `share/pa-platform/packages/pi-pa/dist/session-utilities-extension.js` under your PA installation to the `extensions` array in Pi user settings. Use `context-extension.js` instead if you want only the views without task counts. The local Git view does not require a deployment. [Passive recording](passive-session-recording.md) is a separate opt-in.

For tracked runs, configure [`pi_model` and optional Fish aliases](api/configuration.md#tracked-run-model-preferences) in PAPC at global, team or mode scope. When PA has no preference, set `defaultProvider` and `defaultModel` in Pi's user settings (`~/.pi/agent/settings.json` by default). Use `pi --list-models` for the provider and model IDs available in your profile. `pa run pi --model <id> --provider <name>` overrides that choice for one launch.

## Protected review v1 preflight

```bash
ppa review preflight --ticket PAP-237 --objective-file request.json [--json]
```

This Pi-only command checks existing evidence without writes, Git/tool probes,
network calls, deployment allocation, authorization consumption or attempt/cycle
effects. Exit 0 means static-compatible, **not launch authorization**; exit 1 is
incompatible, exit 2 usage/I/O failure. It reports blocked/deferred checks and
never prints authorization IDs. The same gate precedes protected review deploy
allocation (including dry-run); `deploy --validate` remains team-config validation.

Production review requires strict `pa-review-objective/v1` and
`pa-review-matrix/v1` JSON, exact `requirements:` source/raw digest/ticket approval,
three typed prerequisite profiles and a durable selected readiness binding.
Legacy objectives/matrices require a new artifact/digest and explicit approval;
no historical authority or accounting is rewritten. See
[the shared contract](contracts/protected-review-v1.md) for schemas, migration,
paired producer manifest and installed provenance gates. Existing downstream
PAP-223/232/236 implementation descriptions below are historical compatibility
machinery, not alternative production admission contracts.

Source/isolated-package tests cannot satisfy actual protected-review acceptance.
PAPC-039 producers, PAP-232/PAP-235 integration and separate installation/readiness
approval gate rollout. Baseline CI pairing is not v1 producer proof; require
`corepack pnpm verify:paired-config -- --require-origin-develop --require-review-v1`
for rollout. Protected launch always checks producer pairing and readiness.
Implementation-first merge does not assert live protected-review/UAT acceptance.
Protected review does not create Treehouse custody.

## Terminal child reconciliation (PAP-238)

```text
ppa pi reconcile-child --parent-id ID --child-id ID --ticket TICKET [--apply] [--json]
```

Default inspection is read-only and existing-state-only: no deployment/checkout/slot
allocation, source edit, check execution, Git mutation, registry migration or ticket
write. Missing state stays missing. Inspect reports `eligible` or `blocked`;
eligibility is not approval, execution custody, acceptance or permission to retry.
SQLite readonly WAL observation can update volatile shared-memory reader marks;
it does not update database/WAL records or settlement evidence.

**Apply is native in-session, not a shell prompt.** In the matching live parent's
foreground Pi TUI, while idle, type the exact command above with `--apply` directly
in the input editor (no `!`/shell prefix or slash alias). The runtime consumes it
before model processing, authenticates native `interactive` input, exact parent
Pi process/registry/session/worktree identity, and displays the fresh canonical
repository/worktree, parent/child/ticket/branch, predecessor/final full HEAD,
snapshot/settlement/observation digests and effects. A native selection is required.
After selection, process/session identity is reauthenticated and the same shared
settlement service checks the confirmed observation under the existing mutex.
Cancellation, shutdown, concurrent input or tuple drift grants no authority.

From an ordinary shell, `--apply` fails closed and directs the operator to this
native route. Model tools, inherited environment, an actor name, RPC or
extension-injected input cannot substitute for native origin and confirmation.
No Pi process is spawned to obtain a dialog. This dispatch design was approved
for PAP-238 in ticket comment `c-20261021195511445`.

Recovery requires retained runtime-owned normal terminal execution, process-birth,
launch/predecessor and final-snapshot proof. It resumes one settlement and verifies
parent lease, registry and exact structured ticket HEAD before matching transient
cleanup. Repeated completed recovery reports `already-reconciled` only while all
proof/projections still match. Missing historical proof reports
`legacy-proof-unavailable`; incident reports, borrower absence and user-authored
JSON are not authority. Do not reconstruct borrowers, hand-edit protected state,
discard work or launch a duplicate child. Unknown legacy base, uncertain/live
execution, successor/replacement authority and out-of-scope inventory block.

The versioned JSON schema is `pa-child-reconciliation/v1`, with `mode`, `outcome`,
non-secret identity/full HEAD/digests, each projection state, cleanup state and a
bounded five-field diagnostic when blocked. Text and JSON represent the same
outcome. Exit 0 means eligible inspection or reconciled/already-reconciled apply;
exit 1 means blocked/declined; exit 2 means invalid usage. Duplicate/unknown/missing
flags, arbitrary root/path, token, force, status/snapshot override and actor inputs
are not accepted. Tokens, process fingerprints and private receipts are not output.

Normal automatic failed/partial settlement uses the same core protocol without
relabeling the original software result. Reconciliation does **not** consume or
refresh a continuation approval: dirty follow-on work still requires a separately
valid exact one-use approval and ordinary admission. No review/CI/UAT, native
prepared-child enablement, installation, incident repair, merge or resource return
is implied. Actual packaged native foreground UAT on a separately authorized exact
disposable tuple remains mandatory; fixture tests alone do not satisfy that gate.

## Managed Deployments

Ordinary `ppa deploy` sessions, including foreground, background, and resumed sessions, disable automatic skill discovery with `--no-skills`. Skills from `~/.pi/agent/skills`, `~/.agents/skills`, configured packages, and project discovery are not automatically loaded; the same applies when `PI_CODING_AGENT_DIR` selects another agent directory. Explicitly selected PA skills still load through `--skill`.

Extension discovery remains enabled, including `~/.pi/agent/extensions`, configured packages, and trusted project extensions under Pi's normal discovery/trust rules. PPA does not redirect the user agent directory, change personal settings, or copy resources into deployment folders. Locally installed extensions execute as trusted user code. Ordinary `pi` sessions outside PPA deployments are unchanged.

PPA explicitly supplies exactly one `--extension` naming its trusted `pi-pa` entrypoint. The selected native host registers that entrypoint through its owned factory and excludes discovery of the same physical entrypoint (including symlink aliases), preventing duplicate PA registration from `ppa pi setup`. Other extension collisions retain Pi's startup diagnostics; registering a different PA installation is not silently treated as the selected one. The same trusted entrypoint registers the existing `pa_ticket`, `pa_bulletin`, `pa_registry`, and `pa_status` tools plus question, todo, terminal status, safety interception, and the context UI below.

Protected review launches remain explicit-only: `--no-extensions --no-skills` disables ordinary discovery while the trusted PA entrypoint and selected resources remain enabled. Native host binding, source-output protection, safety interception, and review/admission owners are unchanged.

Pi provider/model precedence is explicit CLI flags, the selected flat mode pair (`deploy_modes[].provider` and `deploy_modes[].model`), then the PPA adapter default. A mode must provide both fields or neither. These fields are meant for Pi. Claude Code prefers `claudecode_model` and uses this pair only when its provider is `anthropic`. Codex, which runs only through `pa run`, uses `codex_model`.

Print, JSON, and RPC execution loads the same extension and commands but does not install an editor, open an overlay, or wait for terminal input. `question` returns a typed `ui_unavailable` result outside TUI mode. PA tools, output bounds, tool-call guards, and terminal result handling remain active.

The native `pa_ticket` tool accepts the typed actions `read`, `show`, `list`, and `comment`. `read` is an exact read-only alias for `show`; only `comment` mutates ticket data and it retains ticket-store serialization. Unknown actions report the accepted action set. Safety interception evaluates declared path fields and bounded shell operands rather than arbitrary question or todo prose. Direct shell deletion remains denied with a complete `ppa trash move <target> --reason '<non-empty>' --yes` alternative.

## Ordinary direct orchestration (PAP-264)

With a direct-only builder configuration (configured `orchestrator`, no
`implement`), PPA binds ordinary source/check custody to its actual authenticated
launcher, registry/process incarnation, physical ticket checkout, lease and
capacity owner. Optional preparation qualification/activation is not required.
Unknown explicit/default modes and retired implement/child/resume requests fail
before resource or runtime effects, including under force.

A missing direct binding is a stop, never an implement or rogue-one fallback.
Live, malformed or uncertain legacy custody prevents takeover. Reload retains
started operations, original failed checks and limits. Writes invalidate affected
checks/acceptance, named checks must pass in order before commit, and independent
review retains its separate exact-candidate read-only reservation.

Before a phase plan, the same authenticated ordinary holder can run `ppa bulletin
list`, `ppa repos list`, own `ppa ticket show <ticket>` / `ppa status <deployment>`
(optionally `--json`), and `date` / `date -u` observations. Read-only preflight also
admits `pwd`, `git rev-parse --show-toplevel`, `git branch --show-current`, `git
rev-parse HEAD`, `git remote -v`, `git status` / `--short` / `--porcelain=v2 -z
--untracked-files=all`, and `git log -n 5 --oneline`. Finite preflight packets may
join only these observations, `ppa repos list`, and the fixed runtime-root label
and printing forms with `;` or `&&`. Selected `printenv PA_REPO PA_WORKTREE_ROOT
PA_MODE` (or the historical `PA_DEPLOY_MODE` spelling) is allowed, never a general
environment dump. An absent variable is not fabricated. These strings are parsed,
not run in a shell: Git uses fixed argv, authenticated physical CWD, no ambient
Git overrides, disabled optional locks/fsmonitor/hooks, and bounded time/output.
None is a phase-check pass, source grant, arbitrary shell or network operation.

Own-ticket `pa_ticket` blocker comments require author `builder/team-manager`.
The write tool also admits a new private self-deployment/self-ticket Markdown log
under the pinned AI usage `sessions/YYYY/MM/agent-team` namespace. Names must be
`YYYY-MM-DD-<self>-builder--builder-agent|team-manager--<ticket>--<slug>.md`.
The date directories must match; source roots, path aliases, symlinks, hardlinks,
foreign/writable directories, external edits and overwrites are refused. Logs
are bounded to512KiB and atomically published mode0600 with byte-identical retry
only; existing files are never chmodded, repaired or replaced.

Foreground failure reporting accepts `ppa registry complete <self> --status
partial|failed --summary '<text>'` (or a double-quoted literal), optionally with
`--log-file` referencing an existing private own log and agent-only integer0..5
`--rating-overall`, `--rating-productivity`, `--rating-quality`,
`--rating-efficiency`, `--rating-insight`, and `--rating-source agent`. Duplicate
or unknown flags, user/system ratings, success and fallback remain denied. It
stages the normal completion payload without publishing a terminal event or
releasing live custody. Wrong identities, unrecognized compound commands and
reporting that overlaps an active source operation remain denied. Reporting
never resets a failure, counter, check proof or in-flight barrier.

Project-specific implementation checks still need an authenticated typed phase
command contract. The fixed PA-platform check vocabulary is **not** a general
npm/Gradle permission, and model plan text cannot authorize extra commands. Do not
repurpose the independently owned full-review matrix. Startup/reporting support
alone does not qualify MVM/TTL implementation, rollout, or installed readiness.

Run the packaged isolated check from the clean, committed candidate root:

```bash
node scripts/pap-264-installed-direct-admission-smoke.mjs
```

The zero-argument command builds that exact Git candidate with the locked Nix
inputs and authenticates its source SHA, physical output, package/config pin and
compiled module hashes **before** importing package code in a disposable process.
The existing Treehouse JSON port returns one disposable existing checkout and the
provider-free adapter executes real launch admission and actual SDK write/edit,
native Bash/check, failure/recheck, reload, commit and settlement operations.
CLI and API invalid selections and legacy/custody denials are checked for zero
forbidden effects. Its bounded JSON ledger distinguishes real fixture writes,
Git/mutex/native-shell processes and deliberately failing fixture checks from
outside-fixture writes, Treehouse lifecycle effects and implement/provider spawns.
Node IO/process/network tripwires are not a general OS sandbox; SQLite and fixed
Git/shell descendants operate on disposable paths. No operator storage or
production qualification/activation receipts are used.

Packaged pin identity is **not** clean merged config pairing. In particular, the
PAPC-047 staged direct-only config must be reconciled by its owner before rollout;
this command does not edit that repository or change the platform pin. Source
regressions, packaged-isolated results, actual loaded operator runtime selection,
protected PAP-232/PAP-235 readiness, independent review/CI and human UAT remain
separately attributable. A passing smoke neither installs a runtime nor approves
activation, merge or checkout return.

## Authenticated read-only helpers

Inside a live protected PPA deployment, these inferred commands use its admitted
physical Treehouse checkout, not the canonical checkout's branch or ownership:

```bash
ppa branch validate
ppa board
ppa repository inspect
```

The optional PPA helper capability is observational only. It correlates registered
physical Git identity, existing live registry/process lineage, the exact durable
ticket branch, Treehouse lease and role-specific protected custody. `PA_*` values
locate this evidence; matching environment strings alone never authenticate it.
Identity, evidence and the complete Git snapshot are synchronously reread
immediately before substantive helper access. Missing, malformed, ended, replayed,
wrong-ticket/mode/path or drifted evidence fails closed; there is no canonical-root
fallback, authority repair or automatic restart.

Orchestrator, implement, worker and review-auto runtimes record their actual spawned
Pi-child process incarnation (PID, Linux process-start ticks and boot identity) in
the private mode-0600 `$PA_DEPLOYMENT_DIR/pi-process-identity.json` before publishing
PID/readiness. Helpers require this historical anchor for their own deployment and
any observed builder owner/borrower, compare it with the live registry process, and
reread it before access. Builder ownership/capacity fingerprints identify the
launcher/supervisor, not the registry's Pi child: the child must be in the live
custodian's process lineage, not have the same numeric PID. Missing anchors on
older deployments fail closed; helpers never synthesize or repair them. A currently live numeric PID
alone does not authenticate stale deployment evidence. Missing legacy launch
anchors reject; helpers never synthesize/repair one or restart a deployment.
Builder roles retain their existing owner/borrower launch-fingerprint checks.

After an authenticated direct child finalizes, its parent may retain an advanced
`authorityGitSnapshot` and a matching current registry HEAD. The owner's
`preLaunchGitSnapshot` and original registry `started` event remain immutable
launch history. All three helpers compare the current registry projection with
that validated current authority snapshot, falling back to launch history **only
when the current snapshot is absent**. Invalid present evidence, a stale old-HEAD
projection, or a mismatched current HEAD rejects; accepting either HEAD is not
supported. This applies to an idle parent and its next admitted direct child,
without changing borrower, capacity, lease or review authentication.

Owner rejections name non-secret categories: `owner-registry-role`,
`owner-registry-binding`, `owner-checkout-binding`, `owner-physical-role`,
`owner-current-head`, `owner-process-incarnation` and `owner-process-lineage`.
Malformed protected records/snapshots report `protected-authority-evidence`.
These categories identify the observed mismatch, not private values or a proven
historical cause. For PAP-257, the sequential source defect is reproducible;
the exact predicate rejected in historical PAPC-056 child d-fa3a75 and installed
0.1.139/source parity remain unproven. Preserve accepted PAPC-056 Phase 1 and its
retained checkout. Before a separately approved Phase 2 continuation, reconcile
fresh selected-runtime and protected parent/child custody evidence; neither this
source correction nor public identity equality authorizes repair or restart.

| Deployment role | Required observational boundary |
| --- | --- |
| builder/orchestrator | Matching live owner and ticket capacity; any direct borrower must also match. |
| builder/implement, parented | Matching live parent owner, exact active direct borrower and shared capacity. |
| builder/implement, standalone | Its own sole live implement owner and ticket capacity, no borrowed authority. |
| builder/worker | Consistency-only selected branch/SHA and lease; no implement/borrower/review custody. An existing orchestrator owner is checked, never acquired. |
| requirements/review-auto | Exact read-only candidate reservation and active authorization; no implement borrower. An optional idle orchestrator retains custody. |

Other modes, ordinary sessions, rogue-one selection evidence, and unauthenticated
standalone Treehouse calls gain no linked-checkout helper authority. Canonical CWD and explicit registered repository selectors retain
their supported behavior. `board --project <key|prefix|basename>` and `board --all`
are neutral data selections, not checkout authentication. An inferred linked board
uses the canonical registered project and observes the existing registry without
initialization/migration. Explicit `repository inspect --repo <key|registered-path>`
continues to target the canonical checkout. Inferred inspection identifies the
canonical root, selected worktree, role and relevant owner slot; missing ownership
is explicit, never substituted from the canonical checkout. Review inspection
without builder ownership is valid and does not acquire it.

`branch validate` reads the admitted worktree's actual branch. Base/nonconforming
names remain advisory warnings with exit 0; authentication or command failures
exit nonzero. `branch create` and `repository quarantine` do **not** consume the
helper capability and gain no linked-worktree mutation authority. Helpers never
acquire/update ownership, capacity or leases, mutate branches, change tickets or
approvals, return checkouts, or launch children.

Failures distinguish `helper-incompatible`, `authority-rejected` and
`command-unavailable`. Each typed rejection is bounded to 2,000 JavaScript
characters and names Condition, Source, Reason, Correction and Resume Action.
Its report explicitly separates implementation launch state (`launched`,
`not-launched`, or `unknown`); ordinary helper authentication reports `unknown`
rather than inferring that implementation failed to launch. A missing diagnostic
executable such as `file` (shell exit 127) is a command-unavailable failure,
separate from a helper path rejection. Neither proves feature cancellation.
Session todo cancellation is not ticket cancellation or approval revocation.
Preserve genuine authority rejections and required matrix failures as failures;
reconcile their evidence before an explicitly authorized retry. This helper repair
never resumes stopped feature deployments or changes their approvals/statuses.
Independent review, CI/UAT, merge and checkout return retain their separate gates.

## Protected Pi review-auto existing-candidate selection

A fresh, non-dry-run Pi `requirements/review-auto` launch selects its candidate
**before immutable planning**. This is an existing-only, read-only route, not
builder checkout preparation. Other teams/modes, non-Pi adapters, dry-runs, and
resume routing are unchanged; resume is not a supported protected review launch.

Immediately before **each new intent**, the orchestrator authenticates the retained
physical leased ticket worktree and resolves its latest clean full lowercase-hex
`HEAD` and exact local `refs/heads/<ticket-branch>` tip. Both must be equal, with
zero staged/unstaged/untracked porcelain-v2 records. Do this after all integration
and implementation commits, not from a remembered implementation SHA or canonical
`develop`. Outside review, use the supported `refreshTicketLinkedBranchHead`
pa-core operation with the exact canonical key/root, worktree root and ticket ID;
reread its result and require matching HEAD while preserving immutable `baseSha`.
An incompatible refresh is a stop condition, not permission to hand-edit storage,
remove/recreate a link, or retarget the review selector.

Before implementation and every new review, compare local `develop`, cached
`origin/develop` and freshly read live remote `refs/heads/develop` against the
recorded approved reference. Drift, conflict or unknown remote state requires
Sinh's decision naming exact old/current SHAs and action. Never fetch/substitute a
reference or rebase/reset silently. An approved integration preserves historical
creation/materialization provenance separately from the approved current reference.

Only then persist a fresh exact launch intent binding ticket, branch, that latest
Feature SHA, both bases, approved matrix source/raw-byte SHA-256, durable Sinh
approval comment evidence, and one unused exact-SHA Review Authorization ID.
The guarded objective file must agree with that intent and the approved
requirements header/ticket. Ticket and repository flags alone are insufficient.
For example, the operator-prepared v1 file has these exact fields
(placeholders are explanatory, not valid launch values):

```json
{
  "schemaVersion": "pa-review-objective/v1",
  "ticket": "PAP-237",
  "branch": "feature/PAP-237-versioned-review-contract",
  "featureSha": "<exact-40-lowercase-hex-candidate-HEAD>",
  "matrixSource": "requirements:agent-teams/requirements/artifacts/<new-approved-v1-artifact>.md",
  "matrixAuthoritySha256": "<approved-64-lowercase-hex-raw-matrix-digest>",
  "matrixApprovalEvidence": "<selected-durable-Sinh-comment-ID>",
  "reviewAuthorizationId": "review-auth:<fresh-lowercase-canonical-UUIDv4>",
  "prerequisiteEvidence": {
    "paired-runtime-ready": "<separate-durable-Sinh-readiness-comment-ID>"
  }
}
```

JSON formatting whitespace (including CRLF) is allowed, but duplicate/unknown
keys and whitespace drift within authority values reject. Copy exact approved
values; do not generate substitute approval evidence. V1's `repository.baseSha`,
`Approved Base SHA` header and materialized ticket link must agree; HEAD or
another branch never supplies a fallback. Historical PAP-232/PAP-236 prose
objectives and two-base headers are not alternate v1 admission forms: migrate
with a new persistent artifact/source/digest and durable approval. Keep the
objective outside the candidate so its creation cannot dirty the checkout.
Only after that durable authority and selected readiness exist is this
canonical-root invocation supported:

```bash
cd /home/sinh/git-repos/sinh-x/tools/pa-platform
ppa deploy requirements --mode review-auto --ticket PAP-237 --repo pa-platform --background --objective-file /absolute/private/operator-prepared-review-objective.json
```

The launcher requires exactly one canonical-repository ticket linked branch in
`materialized` state with the exact branch, immutable 40-lowercase-hex base, and
HEAD equal to the approved Feature SHA. It reads bounded Treehouse v3.1.8 status
(15,000 ms timeout, 1 MiB stdout maximum) and selects exactly one existing lease
whose holder is `pa:<repoKey>:<ticket>`—for this example,
`pa:pa-platform:PAP-237`. Missing/duplicate leases or planned/stale/conflicting
branch evidence reject; review-auto never acquires a checkout or refreshes the
link. The lease must identify the exact physical, registered linked-worktree
root, distinct from the canonical root, with matching top-level, Git dir,
common dir, and registered membership. Symlink aliases, nested paths, primary
roots, wrong repositories, and unregistered checkouts reject. The candidate must
be on the exact branch with `HEAD == local branch ref == Feature SHA`, descended
from **both** the historical materialization base and independently approved
current reference (v1 binds both to `repository.baseSha`), with zero
staged, unstaged, and untracked records in the complete NUL-safe porcelain-v2
snapshot.

Before runtime spawn, PA persists a token-bound **read-only review reservation**
for the exact deployment/ticket/branch/Feature-SHA/checkout/lease/authorization
tuple. Zero builder owners or one live idle same-ticket, same-checkout
orchestrator may coexist. An active implement borrower rejects review; the
active review reservation excludes every new implement borrower for that
checkout. The orchestrator retains custody, not concurrent mutation authority.
Selection performs zero branch operations, Treehouse acquisition/return calls,
ticket linked-branch writes, project-file writes, or builder mutation
lease/ticket-slot/repository-permit acquisitions. PA reservation and deployment
metadata publication are not project-file writes or Treehouse lease changes.

Canonical `repo_root`/plan `repoRoot` remains the registered trust anchor.
Plan repository CWD, process CWD, `PA_REPO`, `PA_WORKTREE_ROOT`, project/memory
root, Git top-level, registry `repo`/`worktree_root`, protected launch repository,
every matrix command cwd, and reviewer candidate metadata instead identify the
same selected linked checkout. No execution path falls back to canonical
`develop`. Ticket, Treehouse lease, reservation, registered Git identity, branch,
HEAD/ref, complete status, and the pinned approved-reference artifact/digest/comment
are reread after planning, immediately before protected launch, and at the
matrix-start boundary. The plan, reservation, registry and reviewer evidence carry
`baseSha` as immutable historical provenance and separate `approvedReference`
authority. Drift rejects without repair. A newer clean commit after intent creation
requires a fresh exact-SHA authorization, never automatic retargeting.

The trusted mode-0600 `team-manager/review-attempt-state.jsonl` start event strictly
requires explicit full lowercase-SHA `candidateHead`, captured from authenticated
actual Git HEAD and verified against branch ref, selected tip and Feature SHA.
Writing, crash recovery, serialization and rereads reject absent, malformed or
conflicting fields; historical failed journals/reports remain unchanged and are
not migrated or accepted by inference. The event's `timestamp` observes
**prerequisite start**, before prerequisite evaluation/authorization consumption.
Protected reviewer metadata names it `prerequisite_started_at` separately from
`executor_started_at`, taken from the later validated terminal ledger `startedAt`.
Do not label ledger start as journal start, backdate, or require the two boundaries
to be equal. The runner rereads the journal before commands and before reviewer
handoff; invalid evidence cannot start the next phase.

PAP-223 matrix authority is unchanged: exact raw digest and approval comment,
one-use authorization, active-review exclusion, complete explicit environment,
ordered executor, terminal ledger, and independent reviewer handoff remain
mandatory. Rejection emits at most 2,000 JavaScript characters containing
`Condition`, `Source`, `Reason`, `Correction`, and `Resume Action`, with zero
matrix-command and reviewer starts. Correct originating evidence outside the
failed launch and obtain a fresh authorized launch; do not switch/reset/clean,
refresh the ticket, replay authority, or use `--force` as a review bypass.

Registry events and GET status expose optional `review_checkout` identity (see
[the data shape](api/data-models.md#reviewcheckoutcorrelationevidence)). Default
status detail adds exactly `Review Candidate`, `Review Branch` (base/Feature SHA),
and `Review Lease` (ID/holder) lines; Team remains `requirements/review-auto`.
There is no builder mutation slot/permit line. Old/ordinary rows omit this
optional evidence rather than inventing a candidate. Terminal publication
preserves the exact candidate tuple. Verified terminal handling finalizes only
its matching PA review reservation, never returns or alters the Treehouse lease,
and never releases an unrelated reservation or retained orchestrator custody.
Uncertain crash/cleanup evidence remains blocking for operator inspection;
retain the checkout and lease rather than infer cleanup success.

These contracts and regressions are preparation, not evidence of a successful
installed independent review. PAP-232 Phase 4/AC7 still requires one authorized
installed PPA independent `requirements/review-auto` deployment to pass the
unchanged nine-command Full Validation Matrix and publish matching reviewer,
ledger, and registry/status evidence. Rogue-one execution is not that proof.

## Supported review matrices and NixOS prerequisites

PAP-236 supports two evidenced layouts, not arbitrary Markdown. Both start at
one exact `### Full Validation Matrix` heading and end immediately before
`## Implementation Plan` (optionally numbered, e.g. `## 13. Implementation Plan`).
The raw UTF-8 authority and extracted command contents/order are preserved;
whitespace, line endings and approval digests are never normalized or rewritten.

| Layout | Ordered section labels | Command shape |
| --- | --- | --- |
| `bold-fenced` | `**Matrix Source:**`, `**Prerequisites:**`, `**Environment:**`, `**Commands (run in this exact order):**`, `**Required Outputs and Artifacts:**`, `**Pass Criteria:**` | Numbered description followed by a Bash fence. |
| `plain-inline` | `Matrix Source:`, `Matrix Authority:`, `Execution Owner:`, `Prerequisites:`, `Environment:`, `Commands (run in this exact order):`, `Pass Criteria:`, `Matrix Rules:` | Numbered command in one backtick span. |

For example, the same inert command content can be represented as:

````text
1. Inert example:
```bash
printf '%s\n' fixture
```
````

or `1. ` followed by the inline code span `` `printf '%s\n' fixture` ``.
These are command-shape examples, not complete approved matrices. The unchanged
NX-055 golden fixture tests nine exact commands without executing them. Duplicate,
mixed, reordered, ambiguous or incomplete sections, malformed fences, unsupported
headings and partial extraction reject. Text inside command fences is data.

Layout and semantic profile are independent. The four evidenced prerequisite
clauses select `current` or `nixos`; a ticket name or copied assertion never proves
admission. Present-but-unsupported semantics produce an unsupported/unverifiable
diagnostic, not an absent-section error. The current profile retains its existing
prerequisite checks and exact environment. The NixOS profile additionally requires
all three objective lines, copied exactly from independently approved evidence:

```text
Prerequisite Baseline Source: <persistent-agent-teams-artifact-path>
Prerequisite Baseline SHA-256: <64-lowercase-hex-raw-baseline-digest>
Prerequisite Baseline Approval Evidence: <durable-Sinh-comment-id>
```

They are all-or-none and permitted only for the NixOS profile. The canonical,
bounded regular baseline artifact is mode `0600`, outside the candidate, with
schema `nixos-prerequisites/v1`. It binds canonical key/root, candidate root,
ticket, branch, Feature SHA, matrix source/digest/approval, one-use authorization
and prospective review deployment ID. It supplies exact command environment,
complete local-input path/Git-top-level/HEAD/status expectations, executable
paths/versions for Git, Bash, Python 3, ripgrep, Nix and `ppa`, complete
upstream/cache/builder/daemon/storage inventories, and explicit positive minimum
free-byte thresholds. Empty inventories must be explicit and independently true;
missing inventory or invented storage defaults reject.

A separate durable Sinh comment is strict JSON with exactly `schemaVersion`,
`source`, `digest` and `tupleDigest`; `schemaVersion` is
`nixos-prerequisite-approval/v1`, and `tupleDigest` is computed with
`nixosTupleDigest`. Matrix approval, baseline approval and review authorization
are distinct. The prospective consumer must be `d-` plus six lowercase hexadecimal
digits and have no prior deployment/authorization history or existing workspace;
the launcher uses that approved identity, never substitutes a random consumer.
Keep raw baseline/authorization in private artifacts and protected transport, not
ordinary logs, ledger or ticket-comment prose.

Fixed launcher-built probes independently check Git identity/HEAD/complete status,
executable versions, Nix flake metadata/config without lock updates, daemon/cache/
builder store pings, HTTPS HEAD or Git ls-remote upstream availability, and free
bytes. No arbitrary shell probe, privileged build, lock/config repair or unapproved
redirect is allowed. Discovered inventories must equal approved sets, not subsets.
Initial observations and immediate pre-execution observations/authority rereads
share one original monotonic budget across protected process handoff: **30 seconds
per probe, 300 seconds total**, including revalidation; no retry resets it.
Only successful observations mark clauses verified. Private
`nixos-prerequisite-observations.jsonl` records bounded classifications/timing,
separately from approved expectations and without authorization or raw service
output. The existing prerequisite-start journal and executor/reviewer ordering
remain unchanged; probe rejection starts zero matrix commands and zero reviewers.

Both profiles pass exactly `PA_REPO`, `PA_TICKET_ID`, `PA_FEATURE_SHA`,
`PA_MATRIX_SOURCE`, `PA_MATRIX_AUTHORITY_SHA256`, `PA_MATRIX_APPROVAL_EVIDENCE`,
`CI`, `HOME=/home/sinh`, `LANG=C.UTF-8`, `TZ=UTC` and launcher-resolved `PATH`.
Current uses `CI=1`. NixOS uses `CI=true` and adds only `PA_APPROVED_BASE_SHA`,
`PA_EXPECTED_BRANCH` and `PA_WORKTREE_ROOT` bound to the approved reference,
exact branch and authenticated candidate. Unknown/duplicate/conflicting variables,
other ambient values and authorization leakage reject.

For syntax, authority, observation or deadline failures, preserve the five-field
diagnostic (`Condition`, `Source`, `Reason`, `Correction`, `Resume Action`, at most
2,000 JavaScript characters) and originating private evidence. Reconcile the
specific section, digest/comment/tuple, inventory/service/storage mismatch or
budget/drift failure before requesting fresh **policy-eligible** authority. Never
waive failed observations, fabricate verified status, reset accounting or retry
an exhausted tuple. PAP-236 does not change NX-055's two recorded attempts, zero
matrix cycles or exhausted unchanged-tuple recovery.

### Separate trusted-launcher activation before independent review

A source build does **not** activate the installed `ppa`. Before PAP-236 independent
review, Sinh/operator must separately approve activation and durably record the
corrected launcher's source revision equal to the latest committed candidate
Feature SHA, absolute launcher path and launcher artifact SHA-256 in the ticket.
Missing activation evidence or runtime drift blocks review. Reauthenticate the
clean candidate and fresh launch intent after all commits; do not silently
retarget old authority. Independent review owns the approved ten-command matrix,
10/10 exit-zero ledger, zero Critical/Major findings and reasoned Minor dispositions,
followed by separately gated UAT. Fixture/build success or rogue-one execution is
not independent review, activation, merge, release or checkout-return authority.
Future NixOS review still needs concrete separately approved baseline values and
eligible review authority; no live NX-055 retry or history reset is authorized.

## Protected structured validation and review handoff

PPA review deployments can receive a launcher-only structured validation handoff. The handoff is not a public CLI input and is never accepted from model output. Before the background runner starts, the trusted launcher consumes the one-use review authorization and binds the ticket, branch, Feature SHA, matrix source and digest, approval evidence, canonical repository identity, authenticated worktree, complete child environment, ordered commands, limits, and exact artifact paths. It writes the protected sidecar atomically with mode `0600`; the runner verifies its deployment identity, rejects hard-linked/symlinked/malformed evidence, reads it once, and unlinks it. The authorization identifier is separate protected review metadata, not a manifest environment variable.

Execution ordering is fixed:

1. PPA authenticates repository and launch authority and consumes the protected sidecar.
2. The Pi validation supervisor performs strict schema, authority, repository/Git, environment, command-safety, numeric-limit, cwd, evidence-path, and artifact-path preflight for the entire manifest.
3. Only after every preflight check passes does the runtime execute commands, unchanged, through `bash -c`, in manifest order with the exact declared cwd and environment.
4. The first exit, signal, timeout, output cap, logging, checksum, artifact, cleanup, or persistence failure stops the run and marks every untouched command `skipped`. Timeout and output-limit handling sends process-group `TERM`, escalates to `KILL` when needed, and verifies the process group is dead before publishing a terminal result.
5. The executor atomically publishes a complete terminal ledger. Only then does the supervisor start one admitted reviewer with bounded evidence references. Both admitted success and admitted validation failure proceed to review; admission rejection starts neither a command nor a reviewer.

For a deployment rooted at `$PA_DEPLOYMENT_DIR`, evidence is stored under:

```text
$PA_DEPLOYMENT_DIR/validation-evidence/
├── commands/001-<command-id>.stdout.log
├── commands/001-<command-id>.stderr.log
├── ledger.json
└── ledger.json.state
```

Every attempted command has separate exact-byte stdout and stderr files, including empty streams. Logs, state, and the terminal ledger are mode `0600`; their parent evidence directories are owner-only. Ledger command records include the original command and cwd, timing, status, exit code or signal, process-group cleanup evidence, and each log's path, byte count, retained-byte count, and lowercase raw-byte SHA-256. Declared artifacts must be exact regular files at normalized paths inside the authenticated worktree: directories, globs, symlinks, aliases, and outside-root substitutions are rejected. Artifact records carry exact byte counts, raw-byte SHA-256, and the expected digest when one was declared.

Model-visible lifecycle output is deliberately small: only manifest start/finish and command start/finish events are emitted, at most `2A+2` events for `A` attempted commands, and each serialized event is at most 2,000 JavaScript characters. Raw stdout/stderr is never copied into those events. The reviewer receives a protected prompt of at most 2,000 characters containing the terminal result, ledger path and SHA-256, evidence root, and the already-bound review metadata. Operators must not paste the authorization identifier, protected sidecar, or raw logs into ordinary model prompts, ticket comments, activity text, or troubleshooting output.

### Rejection, admitted failure, and crash recovery

An **admission rejection** means protected launch evidence or whole-manifest preflight did not agree. It produces a bounded diagnostic with exactly Condition, Source, Reason, Correction, and Resume Action, starts zero commands and zero reviewer, and requires a fresh authorized launch rather than retry/resume.

An **admitted validation failure** means authority and preflight passed but execution failed. The runtime preserves exact evidence for attempted commands, marks all later entries skipped, publishes one complete `failed` ledger, and hands only bounded ledger references to the reviewer. There is no command retry or partial resume.

If the executor throws or the supervisor is interrupted after admission, the supervisor reads the private in-progress state, preserves completed log evidence, marks the interrupted entry `executor_crash` when applicable, marks untouched entries skipped, and atomically publishes one `executor_crash` ledger before reviewer handback. An already complete terminal ledger is reused rather than replaced. Authorization IDs are excluded from command environments, logs, lifecycle events, and ledgers throughout recovery.

### Operator checks and troubleshooting

- If validation is rejected, inspect the bounded five-field diagnostic first. Reconcile the exact protected ticket/branch/Feature-SHA/matrix/repository evidence and launch a fresh review; do not edit or replay the consumed sidecar.
- If a command failed, use `ledger.json` to locate its stdout/stderr files. Check owner-only permissions, compare the ledger byte counts with file sizes, and compute `sha256sum` locally against the recorded 64-lowercase-hex digest. Keep raw content in the operator terminal; do not paste it into model context.
- For `timeout`, `output_limit`, or `cleanup_failure`, inspect `terminationSignals` and require `processGroupVerifiedDead: true`. A missing or false verification is a terminal failure, not a successful timeout cleanup.
- For `artifact_failure`, verify the declared path is normalized, inside the authenticated worktree, and an exact regular file. Do not replace it with a symlink, directory, or glob and do not waive a checksum mismatch.
- For `executor_crash`, compare `ledger.json.state` and the terminal ledger to confirm completed commands retained evidence and all untouched commands are skipped. Preserve both files for diagnosis; never synthesize a passing ledger.
- Treat missing, non-`0600`, partial, aliased, checksum-mismatched, or non-terminal evidence as invalid. Preserve the deployment directory and relaunch only after correcting the originating authority or persistence problem.

## Opt-in existing ticket worktree selection (PPA CLI only)

From the registered canonical repository, a non-builder deployment can explicitly
select a ticket's existing authenticated Treehouse checkout:

```bash
cd /registered/canonical/repository
ppa deploy requirements --mode analyze --ticket PAP-234 --ticket-worktree
ppa deploy requirements --mode analyze --ticket PAP-234 --ticket-worktree --dry-run
ppa deploy requirements --mode analyze --ticket PAP-234 --ticket-worktree --background
ppa deploy requirements --mode analyze --ticket PAP-234 --ticket-worktree --resume d-abcdef
```

Optional `--repo` accepts only a registered key or exact canonical root, never a
linked-worktree path. The exact ticket project must match that repository and
have exactly one explicit `materialized` linked branch with full lowercase
40-character `baseSha` and `headSha`. Planned, duplicate, legacy-incomplete or
conflicting evidence rejects; selection never refreshes ticket evidence.

PPA runs **status only**, with Treehouse v3.1.3's 15-second timeout and 1-MiB
stdout cap. Exactly one leased row must have holder `pa:<repo-key>:<ticket>`.
Its physical path, forward/reverse `.git` metadata, common directory, registered
worktree membership, branch and HEAD must agree. No `get`, return, checkout
lifecycle operation, Git branch action, ticket write, slot, permit, lineage,
mutation lease or borrower acquisition is performed by selection.

Canonical plan `repoRoot` and registry/deployment-context `repo_root` remain the
registered root. `worktreeRoot`, `repositoryCwd`, memory/project root, Pi CWD,
`PA_REPO`, `PA_WORKTREE_ROOT`, deployment-context `cwd`/`repo` and registry `repo`
use the exact selected checkout. Immutable selection evidence is separate from
builder authority; its primer and registry project only safe branch/root
context. It grants no new write permissions or return rights.

Ticket, lease, physical Git and process-verified owner/borrower evidence are
reread before native preflight, immediately before spawn and before dry-run
finalization. A live builder on that exact checkout permits existing `read-only`
access (`requirements/*`), but blocks `non-locking` teams. Stale, malformed or
ambiguous ownership rejects without repair; `--force` does not override this.
Dry-run authenticates and previews the dual-root primer without spawning Pi.
Resume requires the same flag and ticket, the prior canonical repository and
same physical checkout path/Git identity, plus fresh current authentication.
Every selection rejection precedes preflight/spawn and is bounded to 2,000
characters with Condition, Source, Reason, Correction and Resume Action.

The flag is excluded from builder deployments
and the Agent API (no request field). Existing builder and omitted-flag behavior
is unchanged. Selection is neither filesystem sandboxing nor an immutable
post-spawn snapshot. **Paired rollout ticket PAPC-038** owns eligible non-builder
mode root contracts in `pa-platform-config`; runtime support does not establish
broad mode availability before paired validation. PAPC-037 owns worktree-local
dependency and late canonical-reconciliation guidance; PAPC-031/PAPC-036 own
related integration policy.

### Return the checkout when quitting Pi

After a normal exit from an interactive foreground PPA CLI session launched with
`--ticket-worktree`, PPA settles the Pi run and then shows the exact checkout,
branch, full HEAD, and lease. Press Enter to **keep** it, or type the displayed
`yes` followed by its one-time code to request return. This prevents buffered
Pi input from counting as consent. No reply, invalid input, or an interrupt
keeps the checkout. An already blocked checkout is shown as keep-only. Dry runs,
background, non-TTY, and abnormal exits do not ask.

Return requires the exact linked tip to be an ancestor of the registered
repository's local development branch. A dirty checkout (including ignored
files), changed identity, or another managed run blocks return. PPA records
confirmed consent on the ticket, checks again under its existing admission
locks and the registry write fence, then requests one conditional, non-force
Treehouse return. Returning makes the slot reusable and keeps the ticket branch
and its commits; the Pi result is unchanged. A timed-out or unverified return
is reported as unknown with its original reference, not retried automatically.

The fence serializes PPA-managed use, not arbitrary shells or external Git or
Treehouse commands. PPA also refuses a process reported on the checkout by
Treehouse. Do not request return while a manual shell, service, or preview is
using the worktree; do not start one while return is in progress.

## Treehouse-backed builder ticket checkouts

PPA uses the pinned Treehouse v3.1.8 CLI as the checkout lifecycle manager while
PA remains authoritative for ticket branch intent, repository identity, launch
admission, concurrency, and deployment evidence. PPA exposes no standalone
Treehouse lifecycle command. The explicit foreground return above is separate
from builder finalization. PPA does not merge, rebase, delete branches, force
clean checkouts, or claim filesystem sandboxing.

### Exact runtime dependency (PAP-252)

The Nix package provides Treehouse **3.1.8** with fixed hashes for x86_64-linux
and aarch64-linux (`nix/treehouse.nix`). The `ppa` and `cpa` wrappers set
`PA_TREEHOUSE_BINARY` to that same store executable, overriding inherited
values; neither depends on an ambient executable. The PA package also exposes
`treehouse` on PATH. `nix develop` selects the same version. Outside Nix,
managed source launches require an exact 3.1.8 executable (from
`PA_TREEHOUSE_BINARY` or PATH); other versions reject. The optional tracked
worktree path instead checks the required JSON contract.

Before **each** managed status/allocation command, a bounded read-only `--version`
probe must return exactly `v3.1.8`. Missing, unsupported, malformed, NUL, invalid UTF-8,
failed or timed-out probes reject before allocation or branch materialization.
The diagnostic identifies expected version, executable and safe actual version,
without echoing arbitrary version stdout/stderr. Remediation is packaged PPA,
`nix develop`, or an exact supported source executable—not a PATH-filtering shim.

The reviewed upstream contract is tag `v3.1.8`: `cmd/status.go` and
`internal/pool/pool.go` (`LeaseInfo`). Status explicitly validates string `branch`,
boolean `detached`, and string `branch_error`, `recovery_reason`,
`recovery_backup`; a named branch plus `detached: true` contradicts itself.
Allocation explicitly validates string `base_branch` (reporting only, never
branch authority). All prior bounded identity/state/path validation and the
unknown-field allowlist remain; older optional normalized flags remain accepted
inside that allowlist, not as permission to run older binaries. Reported branch
metadata never replaces authenticated Git evidence. Future version changes must
update the pin, version gate, allowlist, fixtures, docs and packaged checks together.

Run `bash scripts/pap-252-packaged-treehouse-smoke.sh /nix/store/...-pa-platform`
or `nix build .#checks.x86_64-linux.treehouse-runtime` for the built-wrapper
regression. It poisons ambient PATH and the inherited executable override,
exercises real isolated allocation/reuse and orchestrator admission through an
in-process recording Pi adapter, and checks canonical/retained-lease invariants.
It does **not** launch a provider-backed Pi session or use live ticket leases.

### Prepare the ticket branch intent

Requirements analysis is plan-first. It runs read-only at the canonical repository
root and records only the canonical repository key/root, exact ticket, approved
full base SHA, exact feature branch, `planned` state, and `create` action. It does
not require or accept a builder checkout, worktree, lease, holder, ticket slot,
or repository permit, and it performs no Treehouse lifecycle or branch action.
After approval, the trusted PPA builder/orchestrator launcher owns capacity
reservation, checkout acquire-or-reuse and authentication, exact branch
action, durable correlation, and implementation spawn.

Record exactly one ticket branch before launch:

```bash
ppa ticket update PAP-189 --linked-branch 'pa-platform|feature/PAP-189-treehouse-workflow'
```

If the local branch is absent, this records `planned` intent without changing
Git. If it exists, PPA records authenticated `materialized` evidence. The same
ticket entry is promoted during checkout preparation; immutable `baseSha` and
refreshable authenticated `headSha` remain the sole branch correlation record.
Legacy linked branches and registry rows remain readable.

### Launch paths

For the canonical path, start the orchestrator from the registered repository
and identify it explicitly:

```bash
cd /registered/canonical/repository
ppa deploy builder --mode orchestrator --ticket PAP-189 --repo pa-platform
```

PPA atomically reserves the ticket and one of four repository permits before it
calls Treehouse. It derives holder `pa:pa-platform:PAP-189`, reuses exactly one
matching lease or runs bounded `treehouse get --lease --lease-holder ... --json`,
authenticates the returned physical linked worktree, and materializes or selects
the ticket branch there. For this authenticated Treehouse builder flow,
Pi's CWD, `PA_REPO`, and `PA_WORKTREE_ROOT` are that exact checkout. Canonical
identity remains separately available as immutable plan `repoRoot`, deployment
and registry `repo_root`, and repository lease evidence. Canonical branch, HEAD,
and raw porcelain-v2 bytes must remain unchanged.

An operator may instead prepare the lease with Treehouse v3.1.8, `cd` to its
exact physical root, and omit `--repo`:

```bash
treehouse get --lease --lease-holder pa:pa-platform:PAP-189 --json
cd /exact/path/reported/by/treehouse
ppa deploy builder --mode orchestrator --ticket PAP-189
```

PPA never accepts an explicit worktree path. It requires one matching lease and
checks path, lease ID, holder, Git top-level, Git dir/common dir, registered
worktree membership, ticket branch, and HEAD before runtime preflight or spawn.
The launcher and adapter also require Treehouse path, runtime CWD, `PA_REPO`,
`PA_WORKTREE_ROOT`, protected background configuration, and parent registry
execution path to agree exactly before Pi/native-host preflight or child spawn.
Missing, canonical-root, relative, stale, or conflicting runtime path evidence
fails closed while preserving the Treehouse checkout and branch.
Treehouse v3.1.8 free status rows are valid when their non-`leased` status is
paired with `lease_id: ""`, `lease_holder: ""`, and `leased_at: null`; PPA then
makes exactly one bounded lease-acquisition call. Leased rows still require a
complete non-empty lease ID and holder. Contradictory, malformed, duplicate,
unexpected, truncated, or over-1-MiB JSON fails closed; human output is not
evidence. A branch/HEAD/status drift or partial failure
starts no Pi worker, automatically finalizes only matching PA evidence, and
preserves the Treehouse lease and branch for inspection. Diagnostics name the
condition, source, reason, correction, and resume action and are bounded to
2,000 characters.

Only one live builder launch is allowed for a repository/ticket, with at most
four distinct live ticket builders per canonical repository. Persistent inactive
Treehouse leases do not consume those four PA permits. A direct parented
`builder/implement` must be launched in background by its live orchestrator and
may use either `--repo <registered-key>` or `--repo <exact-canonical-root>` to
identify the parent's canonical repository. Those values are identifiers only:
protected live-parent evidence selects the existing authenticated worktree, and
the child runtime CWD, `PA_REPO`, `PA_WORKTREE_ROOT`, registry `repo`, execution
root, and memory root all remain that worktree. Registry/plan `repo_root` remains
canonical. There is no canonical-root child execution mode.

The parented child must exactly match the parent's ticket, checkout, lease,
branch, Git identity and full HEAD, slot, permit, lineage, CWD, and protected
environment. It reuses those values and performs no second checkout acquisition,
branch selection/materialization, ticket-slot reservation, repository-permit
reservation, or lineage creation. All protected sources are reread immediately
before spawn. Wrong, ambiguous, linked-worktree, nested, symlinked, unrelated,
or drifted selectors/evidence fail before child spawn with a redacted five-field
diagnostic bounded to 2,000 characters.

A standalone ticketed `builder/implement` remains allowed only when launched
from the matching free leased checkout, with `--repo` omitted and no live owner;
explicit keys, paths, and canonical-root execution still reject.
Canonical-root, wrong-checkout, duplicate-ticket, fifth-ticket, or
mismatched-parent attempts fail before Pi spawn. Requirements and non-builder
modes do not enter this ticket-checkout acquisition flow. Protected Pi
`requirements/review-auto` uses the existing-only candidate-selection exception
above; all other routes retain their existing canonical/linked CWD behavior.

Verified success, failure, or crash handling refreshes authenticated `headSha`
and finalizes PA ticket/worktree slots, permits, mutation leases, and borrowers.
Builder finalization never returns the Treehouse checkout.

### Return an integrated ticket worktree

From the registered repository, open a standalone terminal outside any agent
session. Start with `ppa worktree list` to see free capacity and preliminary
checks. Choose one of these forms.

```bash
ppa worktree return PAP-433
ppa worktree return --slot 12
ppa worktree return --all-done
```

A single selection can precede Done. Bulk selection skips tickets outside Done
and prompts once per eligible checkout. Inspect the full HEAD and local
integration proof, lease identity and generated paths. Check for external use
yourself because process visibility may be incomplete. Type the fresh code
only if the checkout is idle. Enter keeps it leased. A terminal cannot establish
human identity against another program controlling that same terminal.

Before each confirmation, check the slot-relative list of directories, regular
files (including hidden files) and symlinks. A directory moves as a unit to
recoverable Trash. Symlink targets stay in place. An incomplete, unsafe or
oversized list blocks confirmation. See the ticket audit for recovery IDs.
If a request is interrupted, preserve the records and have the operator verify
the original lease before proceeding. Never repeat an uncertain request.
If the original lease is absent, use the exact `ppa worktree-return reconcile
--lease` command and digest printed with the pending operation. This records
the observed release without resubmitting it. Reconciliation and advanced
`ppa worktree-return preview` require trusted observer coverage, which is
unavailable in this build. Preserve the receipt and ask the PA maintainer
to verify the original lease and ticket audit. A different lease in that
slot can be returned only after PA verifies the new assignment, checks
that the earlier lease is absent from the entire pool and obtains fresh
confirmation. This leaves the old receipt unresolved and never retries it.

Even after a successful rollback, PA retains the attempt record. Check the
original files against the Trash IDs and ask the PA maintainer to investigate
the interrupted preparation. Do not clear the audit or retry the same lease.
No Done update, launch or built-in timer schedules a return. Existing user
units and saved policy records remain operator-managed.

#### Generated files and Trash

Use `ppa worktree-return policy show --repo <key>` to inspect the saved patterns.
The default is empty. Manual return has one exception for the ignored root
symlink `.pre-commit-config.yaml` pointing directly to
`/nix/store/<32-character Nix hash>-pre-commit-config.json`. PA checks the link
text without opening its target. For example, if `ppa worktree list` flags
that link in slot 12, use `ppa worktree return --slot 12` to review it.
The prompt includes a line like this one.

```text
symlink ".pre-commit-config.yaml" (one-time confirmation outside the manifest)
```

The code confirms this lease and the complete displayed inventory once.
It saves no policy. Ordinary preview still requires manifest coverage.
Other unlisted files, including a regular copy of that config, block return.
PA also refuses recognizable private or local settings even under a listed
directory. It checks names and filesystem identities without reading file
contents, so review the list for sensitive data yourself.
Keep any user data out of approved directories. Review each pattern and its
contents with the repository owner before configuring it.

The policy file is `$PA_PLATFORM_DATA/worktree-return/policy.json`. The data
directory defaults to `~/.local/share/pa-platform`. Use operator-owned real
directories (mode 0700) and a regular file (mode 0600), without symlinks or
hard links. For a new policy only, this example allows ignored files under
the top-level `dist` directory of the illustrative repository `sample`.

```json
{"repos":{"sample":{"manifest":["dist/**"]}}}
```

Patterns are repository-relative. A single `*` matches within one component.
Use `**` as a whole component for descendants. Avoid broad patterns.
Preserve existing repositories, revisions and audit history. Ask the policy
owner to coordinate any edits while no other operation is running. Always
check the paths in the confirmation prompt before agreeing.

### Conditional return requires Sinh's fresh approval

Return is a separate operator-approved action, never deploy cleanup. First prove
there is no live PA owner, Git is clean and committed, and freshly display the
exact repository key/root, ticket, physical path, branch, full HEAD, lease ID,
and holder. Ask Sinh interactively for fresh approval of those exact values and
persist that approval and all identities in a durable ticket comment. If the
approval, comment, or any identity check is missing or changed, stop and retain
the lease.

Only after those gates may PPA make one non-force conditional attempt:

```bash
treehouse return --if-lease-id <exact-lease-id> --if-lease-holder <exact-holder> <exact-physical-path>
```

Never add `--force`, and never invoke return automatically. A nonzero result
leaves the outcome unverified and is reported as a blocker; PPA provides no lifecycle
command to retry, prune, or destroy it.

### PAP-189 implementation evidence

| Acceptance criterion | Disposable evidence |
| --- | --- |
| AC1 | `linked-branch-lifecycle.test.ts` and `treehouse-ticket-concurrency.test.ts`: planned promotion, immutable base/head, exact local develop, canonical byte snapshot. |
| AC2 | `pi-treehouse.test.ts`: zero-lease acquire, sole-lease reuse, physical checkout plan/CWD/environment, branch materialization. |
| AC3 | `pi-treehouse.test.ts`: operator-prepared authentication plus malformed, duplicate, path, parent, and pre-spawn drift rejection. |
| AC4 | `treehouse-ticket-concurrency.test.ts` and `pi-treehouse.test.ts`: duplicate/fifth and concurrent cap, terminal/crash PA finalization with Treehouse lease retained. |
| AC5 | `pi-treehouse.test.ts`: parented exact-match/mismatch and standalone linked-checkout/canonical-root admission. |
| AC6 | `primer.test.ts`, `cli-core-command.test.ts`, and `pi-treehouse.test.ts`: fresh approval, durable comment, conditional non-force guidance, and no automatic return call. |
| AC7 | `registry.test.ts`, `deploy-status.test.ts`, `agent-api.test.ts`, and existing PPA deploy suites: optional projections, pre-change migrations, requirements/non-builder, canonical, and linked-worktree regressions. |

All named fixtures create temporary Git repositories, Treehouse responses, PA
homes, ticket stores, and registry databases. They do not use or return a live
Treehouse checkout.

### PAP-215 plan-first integration evidence

PAP-215 pins merged `pa-platform-config/develop` commit
`d82429b9f88efadba5ddafa1829e250f5731ad02`. Paired validation generates the
`requirements/analyze`, `requirements/analyze-auto`, and `requirements/spike`
primers and requires canonical ticket/base/branch planning, zero
requirements-time checkout prerequisites, builder-owned materialization,
one-lineage/four-ticket capacity, operator-only return, and non-Pi/runtime
boundaries. A negative fixture restores a stale operator-prepared-checkout
prerequisite and must be rejected. This paired evidence does not itself prove
PAP-189 runtime enforcement or grant post-cap review authority.

## Bundled Editor Selection and Composition

The default package and aliases bundle **pi-vimmode**. **proper-base** remains off by default. Selection happens when building the package; a launch cannot enable a plugin missing from that build. `pa run pi` loads Vim when bundled, uses Pi's base editor when not, and loads other bundled editors only with `PA_RUN_EDITORS=1`.

Use `lib.mkPaPlatform system { ... }` to select a different package. These are the four supported combinations (`pa-platform` is the flake input and `system` is the target Nix system):

```nix
# Neither plugin.
ppaPackage = pa-platform.lib.mkPaPlatform system {
  enablePiVimMode = false;
};
```

```nix
# pi-vimmode only (the default).
ppaPackage = pa-platform.lib.mkPaPlatform system { };
```

```nix
# proper-base only.
ppaPackage = pa-platform.lib.mkPaPlatform system {
  enablePiVimMode = false;
  enableProperBase = true;
};
```

```nix
# Both plugins.
ppaPackage = pa-platform.lib.mkPaPlatform system {
  enablePiVimMode = true;
  enableProperBase = true;
};
```

For example, a flake can expose the selected package for inspection and also add it to a NixOS configuration:

```nix
{
  inputs.pa-platform.url = "github:sinh-x/pa-platform";

  outputs = inputs@{ self, nixpkgs, pa-platform, ... }:
    let
      system = "x86_64-linux"; # or "aarch64-linux"
      ppaPackage = pa-platform.lib.mkPaPlatform system {
        enablePiVimMode = true;
        enableProperBase = true;
      };
    in {
      packages.${system}.ppa = ppaPackage;
      nixosConfigurations.my-host = nixpkgs.lib.nixosSystem {
        inherit system;
        specialArgs = { inherit inputs; };
        modules = [
          ({ ... }: { environment.systemPackages = [ ppaPackage ]; })
        ];
      };
    };
}
```

Replace `my-host` and the system with the consumer's own values. After changing the input or options, update the lock and rebuild the selected consumer output:

```bash
nix flake lock --update-input pa-platform
nix eval --raw '.#ppa.drvPath'
out=$(nix build --no-link --print-out-paths '.#ppa')
# NixOS consumers can then apply the same evaluated package:
sudo nixos-rebuild switch --flake '.#my-host'
```

A build with both plugins registers `pi-vimmode` 0.9.0 first and `proper-base` 0.5.0 second. proper-base therefore remains the outer editor wrapper around the Vim editor. A one-plugin build registers only that factory; a build with neither plugin retains Pi's base editor. Startup, resource discovery, `/reload`, new/resumed/forked sessions, and shutdown retain one active selected editor chain; cleanup removes stale handlers, timers, overlays, and cursor state before replacement. The selected upstream sources and defaults are bundled unchanged.

When selected, pi-vimmode starts in **insert** mode. Press Esc for normal mode and `i` to return to insert mode. Its supported motions, edits, visual modes, registers, marks, macros, prompt search, and Ex-style commands retain upstream 0.9.0 behavior. `/vimmode`, `/vimmode on`, `/vimmode off`, `/vimmode status`, and `/vimmode reload` control the current runtime. This is practical modal prompt editing, not a claim of complete Vim compatibility. JSON settings remain under the `piVimMode` key; start mode, cursor style, keymap, protected overrides, status items, and other defaults are unchanged.

When selected, proper-base keeps its 0.5.0 defaults for automatic session titles, model-preserving `/clear`, project prompt history and reverse search, prompt editing/cancellation, autocomplete, collapsed settled tool rows, transcript navigation, footer composition, image handling through packaged `sharp`, skill/image context transforms, and its commit-command guard. Internal commands beginning with `__proper-` remain reserved. PA's destructive-command and sensitive-path interception still runs independently, so the bundled editor cannot bypass PA tool-call policy.

### Verify the built artifacts and runtime

The following inspection is read-only and uses the Node 22 executable from the built package. Change the two expected names to match the chosen combination and do not inspect implementation source:

```bash
export OUT="$out"
export EXPECTED='["pi-vimmode","proper-base"]' # [], either one, or both in this order
"$OUT/libexec/pa-platform-node" --input-type=module --eval '
  const { existsSync, readFileSync } = await import("node:fs");
  const root = `${process.env.OUT}/share/pa-platform/packages/pi-pa`;
  const pkg = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
  const provenance = JSON.parse(readFileSync(`${root}/dist/pi-extension/vendor/provenance.json`, "utf8"));
  const expected = JSON.parse(process.env.EXPECTED);
  const imports = { "pi-vimmode": "#pi-pa-vimmode", "proper-base": "#pi-pa-proper-base" };
  if (JSON.stringify(provenance.selectedSources) !== JSON.stringify(expected)) process.exit(1);
  for (const name of Object.keys(imports)) {
    const enabled = expected.includes(name);
    const bundle = `${root}/dist/pi-extension/vendor/${name}.js`;
    const license = `${root}/dist/pi-extension/vendor/licenses/${name}-LICENSE.txt`;
    if (existsSync(bundle) !== enabled || existsSync(license) !== enabled || Object.hasOwn(pkg.imports, imports[name]) !== enabled) process.exit(1);
  }
  console.log({ output: process.env.OUT, selected: expected, imports: pkg.imports });
'
"$OUT/bin/ppa" pi preflight
"$OUT/bin/ppa" pi smoke-tools
```

The preflight must report the packaged Pi-host addon and a Node 24 host. `smoke-tools` must report all eight managed PA tools as passed. Its factory and command evidence is exact and ordered for each choice:

| Choice | `extension.factories` | `extension.commands` |
| --- | --- | --- |
| Neither | `[]` | `["pa-context","pa-git-context"]` |
| pi-vimmode only | `["pi-vimmode@0.9.0"]` | `["vimmode","pa-context","pa-git-context"]` |
| proper-base only | `["proper-base@0.5.0"]` | `["fast-global","__proper-restore-model","clear","__proper-cancel-prompt","pa-context","pa-git-context"]` |
| Both | `["pi-vimmode@0.9.0","proper-base@0.5.0"]` | `["vimmode","fast-global","__proper-restore-model","clear","__proper-cancel-prompt","pa-context","pa-git-context"]` |

After `ppa pi setup`, start a new Pi session or run `/reload`. `/vimmode status` exists only when pi-vimmode was selected; proper-base-only behavior can be checked with its model-preserving `/clear` and prompt history. Neither command should be attributed to a disabled plugin.

## State and Removal Ownership

Pi state and proper-base state belong to the selected Pi user agent directory (`PI_CODING_AGENT_DIR`, normally `~/.pi/agent`), not to the PA package registration. The pinned, unmodified pi-vimmode v0.9.0 configuration paths are an upstream exception and remain fixed under `~/.pi/agent`.

- proper-base writes one private JSONL file per encoded working-directory key under `proper-history/`. It loads at most 200 entries, skips prompts longer than 4,096 characters, reads at most the newest 512 KiB at startup, and compacts stores over 2 MiB to the newest 2,000 valid entries. Delete one file to forget one project key, or the directory to forget all proper-base history.
- pi-vimmode reads `piVimMode` JSON settings from `~/.pi/agent/settings.json` and may load the operator-owned `~/.pi/agent/pi-vimmode.config.js` trusted JavaScript file. These fixed paths do not follow `PI_CODING_AGENT_DIR`. The JavaScript file is unsandboxed user code. Use `/vimmode reload` after changing it.
- Git context selection remains project-owned under the guarded Pi project configuration directory documented below. Todos remain authoritative session-branch state inside Pi's session file. Managed deployments additionally publish the latest complete active-branch state to the private status sidecar documented below; ordinary sessions do not.

`ppa pi setup`, `status`, and `remove` own only the two package entries described above. Removal preserves extension state, Git context selection, todos, sessions, and unrelated packages.

## Existing Linked-Worktree Deployments

Run `ppa deploy` without `--repo` from an existing Git linked-worktree root or
any physical descendant to keep Pi in that exact worktree. PAP-195 supersedes
PAP-162's linked-worktree prohibition only for this authenticated PPA
CWD-inference path; explicit inputs and non-Pi adapters retain the prior
restriction. PPA authenticates the
worktree by its physical Git directory, common directory, reciprocal `.git`
metadata, and exact membership in the registered primary checkout's physical
`git worktree list`, then requires the common directory to identify exactly one
registered primary repository. PA does not create, switch, move, prune, lock, unlock, or
remove a worktree or branch.

For every authenticated linked-worktree launch, the two roots retain deliberately
different identity domains:

- `repo_root` identifies the registered primary repository and remains the
  canonical trust anchor.
- `worktree_root`, `PA_REPO`, `PA_WORKTREE_ROOT`, `repositoryCwd`, registry
  `repo`, project and memory access, Git snapshots, and Pi process CWD identify
  the selected execution worktree.
- Canonical registry/configuration evidence is compared only with the registered
  key/root pair. Runtime evidence is compared only with authenticated
  `worktree_root`; the two roots are not required to be the same path.
- Explicit `--repo <registered-key-or-primary-path>` ordinarily executes at the
  primary root, even when invoked from a linked worktree. Authenticated direct
  background PPA `builder/implement` instead uses the protected parent's
  worktree; protected Pi `requirements/review-auto` instead selects the sole
  existing ticket candidate before planning, as described above. In both
  exceptions a key or exact canonical root identifies canonical identity only.
  Explicit worktree paths remain invalid, and neither exception creates a
  canonical execution mode.

Ordinary authenticated linked worktrees may be dirty for foreground or
background PPA launches; protected Pi review-auto requires a clean exact
candidate instead. Admission records branch, full HEAD, and staged/unstaged/untracked
state without changing files. Ownership evidence is stored under the physical
per-worktree Git directory, never beneath the worktree's `.git` file. One live
`builder/orchestrator` and one live implement-slot deployment may coexist in an
exact linked worktree; every other builder mode shares the implement slot.
Sibling worktrees have independent slots. Token-verified transfer, borrowing,
and cleanup affect only the exact slot and worktree.

Primers, environment, background configuration, registry start events, default
status detail, and runtime spawn evidence carry both roots. `PA_REPO` is
execution-scoped to `worktree_root`, while canonical identity remains
`repo_root`. `ppa status <id>` shows `Repo Root`, a distinct `Worktree`, and
`Repo Slot` when recorded.

## Orchestrator Branch Reconciliation

A foreground Pi `builder/orchestrator` has two supported direct-child entry
paths. It may launch already on a clean exact ticket branch in the registered
primary root or an authenticated linked worktree; ordinary borrower admission
then leaves the parent lease bytes unchanged. It may instead launch only at the
registered primary root on clean configured `develop` synchronized with the
local `origin/develop` remote-tracking ref, create the exact branch with the
existing `ppa branch create` command or select an existing exact branch with
`git switch`, and request one direct background `builder/implement` child
without restarting the orchestrator.

The child-admission gate, not the launcher, authenticates that one-way change.
Under the repository mutex it rechecks parent process lineage and registry
state, primary-root and physical Git identity, the same parent/child ticket,
both configured feature-branch patterns (execution repository and ticket
project), complete clean Git evidence, borrower/slot exclusion, and the immutable
launch-time local develop/remote-tracking HEAD pair plus a no-drift reread. It performs no fetch or other network access and
never creates, switches, cleans, stashes, resets, commits, or discards work. A
new branch may retain develop's HEAD; an existing branch may have another exact
40-lowercase-hex HEAD.

Successful reconciliation replaces only the parent's authoritative Git snapshot
and publishes borrower evidence carrying that same complete snapshot. Both
mode-`0600` files remain within the 65,536-byte evidence limits. Replacement and
publication are one logical transaction: publication failure removes no
unrelated evidence, restores the prior parent bytes exactly, and spawns no
runtime. Dirty or stale states, missing local remote refs, ticket/pattern
mismatch, repeated transitions, linked-worktree transitions, physical identity
drift, and live ownership conflicts fail with bounded structured recovery
diagnostics before spawn. This transition path is Pi-only and does not broaden
policy.

## OpenAI-to-Codex Mapping

PPA applies this normalization only after Pi runtime precedence has resolved the
effective provider/model pair. The mapping is provider-bound and does not change
Retired or unsupported runtime values:

| Effective provider | Effective model | Pi command values |
| --- | --- | --- |
| `openai` | `openai/gpt-6.1-sol` | `openai-codex` / `gpt-6.1-sol` |
| `openai` | `openai/<model>` | `openai-codex` / `<model>` |
| `openai` | `<model>` | `openai-codex` / `<model>` |
| `openai-codex` | `openai/<model>` | `openai-codex` / `<model>` |
| `openai-codex` | `<model>` | `openai-codex` / `<model>` |
| any other provider | any model | provider and model unchanged |

Only one leading `openai/` model prefix is removed. PPA defaults to configured `openai` / `openai/gpt-6.1-sol` when the flat pair is
absent, so Pi-local configuration cannot silently select Luna. Empty values
remain omitted only for direct low-level session-command callers; managed
`ppa deploy` resolves a complete pair before spawn.

The same normalized values are used in both command paths:

- Managed `ppa deploy` command construction.
- Pi Agent API/session command construction, including resumed sessions.

PPA does not install, provision, or manage OpenAI/Codex authentication. The
operator must authenticate Pi separately with the `openai-codex` provider. The
normalization changes identifiers only; it does not select a fallback model or
alter credentials.

## Interactive Tools

### Structured questions

The sequential `question` tool accepts a question, an optional short header, Pi-style `{ label, description? }` options, and `multiple: true|false`.

- Single-select returns one predefined answer or one non-empty custom answer.
- Multi-select combines zero or more predefined answers with at most one custom value.
- Escape returns a typed cancelled outcome.
- TUI interaction is unavailable in RPC, JSON, and print modes; those modes return immediately with a typed `ui_unavailable` outcome and never wait for terminal input.
- Empty option lists return a validation outcome without opening a component.

Result details distinguish selected options, custom input, cancellation, unavailable mode, and successful answers. Text sent to the model is bounded to 50 KiB and 2,000 lines and includes a truncation marker when shortened.

### Session todos

Use optional positive integers `parentId` and `estimateSeconds` on `todo` add.
Start the root task before transferring work to a child. Resolve every child
before closing the parent separately. The branch owns the first observed
start and end times. External readers freeze unverified branches at publication.

The sequential `todo` tool supports `list`, `add`, `update`, `start`, `complete`, `cancel`, and `reorder`. Tasks have monotonic session-local numeric IDs, stable order, status, text, and dependency IDs. Only one task can be `in_progress`; starting another returns the prior active task to `pending`. Completed and cancelled tasks are terminal and cannot be reopened or edited.

Unknown IDs, self-dependencies, dependency cycles, incomplete dependencies, and invalid terminal mutations are rejected atomically. Every result stores the complete task snapshot and next ID in structured details. Pi reconstructs the latest snapshot on the active session branch after reload, resume, and tree navigation. A separate/new session starts empty. Ordinary sessions do not write an external task file or synchronize todos between sessions. Full structured snapshots intentionally have no fixed task or text limit, so very large lists can increase Pi session-file size; textual tool output remains bounded to 50 KiB and 2,000 lines.

For managed Pi deployments, the trusted todo extension is also the snapshot producer. After `session_start` restoration, each `session_tree` active-branch change, and every todo result, it synchronously publishes a version-1 complete snapshot to `$PA_DEPLOYMENT_DIR/deployment-tasks.json`. The validated snapshot contains the deployment ID, ISO freshness timestamp, complete ordered task array, monotonic `nextId`, each lifecycle status, and dependency IDs. The writer creates a private temporary file, sets mode `0600`, and atomically renames it over the prior snapshot. A successful callback therefore makes complete evidence available to the next status invocation without polling. A failed write is non-fatal, retains the prior complete sidecar, and appends a bounded activity diagnostic. Terminal completion, partial completion, failure, and crash reconciliation do not delete the last successfully written snapshot.

Default `ppa status <deploy-id>` detail appends this section only when registry evidence identifies a Pi deployment:

```text
Session tasks: 1/3 completed
  Freshness: 2026-08-29T12:34:56.000Z
  ✓ #1 Discover
  ▶ #2 Implement ← #1
  ○ #3 Verify ← #1,#2
```

Rows retain stable task `order`/`id` ordering and share Alt+I's lifecycle markers: `○` pending, `▶` in progress, `✓` completed, and `−` cancelled. Dependency IDs follow `←`; at most one row is active. The completed count includes only completed tasks, while total includes cancelled tasks. A valid empty snapshot renders `No session tasks`.

Before parsing, status rejects a sidecar larger than 5 MiB. Missing, malformed, unsupported-version, deployment-mismatched, oversized, or unreadable evidence renders a bounded `Session tasks: unavailable` / `Tasks unavailable: <reason>` section without hiding the deployment detail or changing a valid lookup's exit code from 0. Rendered task evidence is capped at 50 KiB and 2,000 lines; truncation retains the header and emits an explicit task-omission notice. Task text is stripped of ANSI and terminal controls and normalized to one terminal-safe row.

CPA writes the same snapshot format from its native Task tools. Default status detail reads the snapshot for any runtime; status lists, `--activity`, `--wait`, `--report`, and `--artifacts` keep their existing structures without a task section. `ppa status` is read-only: it neither mutates tasks nor aggregates child task lists. Managed todo guidance requires two-or-more-step work to initialize tasks after discovery and before the first target-repository mutation, complete or cancel the prior active task before starting the next phase except when transferring to a child, and complete or cancel an active task before shutdown. These checkpoints are observable guidance, not an automatic completion gate.

The shared default single-deployment header used by all adapters now renders exactly one Team line as `  Team:     <team>/<mode>` when a recorded mode is non-empty. If mode is absent, the byte-equivalent team-only fallback remains exactly `  Team:     <team>` with no slash or synthetic value. This human-readable formatting performs no additional I/O; list and alternate status paths remain unchanged. Structured registry and API fields are unchanged.

The snapshot/status implementation adds no external runtime dependency and remains compatible with Node.js `>=22.19.0` and the Pi APIs available since `>=0.80.8`; the synchronized `pi-pa` package continues to require Pi `>=0.84.4`.

## Context Status and Sidebar

The extension uses Pi's additive `setStatus` API, so Pi's built-in footer remains installed. For a managed Pi deployment, PPA copies the immutable execution plan's exact registered `repoKey` into the Pi child environment as `PA_REPO_KEY`. Context state reads that existing environment value and Pi's existing `ctx.cwd`; compact rendering performs no registry or filesystem identity query and never derives the repository key from a path.

Managed compact status includes PA deployment/team/mode/ticket identity, provider/model, repository, Git branch/dirty state, and todo progress/active task. In the existing repository position, immediately after provider/model and before Git, it renders the adjacent segments `repo:<PA_REPO_KEY> • cwd:<ctx.cwd>`. The repository key identifies the canonical registered repository, while CWD is the exact Pi execution directory: a primary-root deployment can have matching canonical and execution paths, whereas a linked-worktree deployment retains its distinct authenticated worktree path. Canonical `repo_root`, repository key, and execution CWD are separate identity domains and are not substituted for one another.

If `PA_REPO_KEY` is missing or blank in a managed session, the compact segment is exactly `repo:unavailable`; neither canonical root, execution CWD, nor a path basename is used as a fallback. Before the repository key and CWD are placed in compact status, each maximal run of C0 or C1 controls (including any embedded newline run) is replaced by one ASCII `?`. Printable characters otherwise remain in their original order and are not abbreviated, so these compact values contain no C0/C1 control or embedded line break.

The compact value remains one complete additive `setStatus` string. The extension does not install a custom footer or add a second width-clipping algorithm: Pi retains footer width handling and may reduce later-segment visibility at narrow widths. Run `/pa-context` or press Alt+I to toggle the same initially hidden PA Context overlay. Alt+I and Alt+G share the exact overlay geometry: top-right anchor, 68% terminal width, 42-column minimum width, 90% maximum height, and a one-column right margin. Context and its Ticket tab are available from **100 columns** (and six terminal rows); below that they are hidden and do not capture editor keys. Alt+G retains its **120-column** threshold. Compact status remains the fallback. Escape or Alt+I hides Context and restores editor focus. Overlay lines use Pi's Unicode-aware wrapping and a height-aware viewport, not bottom cropping.

Context opens first. While the overlay is focused, **Tab / Shift+Tab** switches Context and Ticket; **Up/Down**, **PgUp/PgDn**, and **Home/End** scroll the selected tab, with independent offsets and visible line position. Context includes wrapped tasks and the effective immutable launch objective (or explicit unavailable). The objective is not added to compact status, notices or the transcript. Text preserves hard line breaks; terminal controls and bidi overrides become inert `?`, CR/CRLF become LF, and tabs become four spaces. Each task, objective and ticket field is limited to 16,384 UTF-16 code units; at most 256 tasks and 131,072 code units per tab are rendered. Over-budget text is explicitly marked `[truncated]`.

Ticket is a read-only summary of the **verified current** ticket: ID, project, title, status, priority, assignee, summary and description, with detail read time. It does not open attachments, comments or edit controls. Reads occur on opening Ticket, identity change, verification recovery while open, and focused **r** retry—not continuous same-ticket metadata polling. Loading, no ticket, unavailable details and withheld/unverified identity are distinct. Failed B reads never substitute A. Switching away, hiding and shutdown invalidate outstanding details. Viewing performs no ticket/registry initialization or writes.

Repository/Path identity semantics are unchanged. In a managed linked-worktree deployment, its `Repository` field is the canonical registered `repo_root`, while `Path` is Pi's execution-worktree `ctx.cwd` and `Git` is looked up from that same execution worktree. It does not resolve the repository again or use the canonical checkout for Path/Git state. Git and todo compact segments are also unchanged.

Relevant session, model, todo, tree, turn and idle events remain coalesced to at most one refresh per 2,000 ms. Command observations share the same serialized lane; native association readback publishes before its success notice and invalidates older observations. Git and deployment lookups retain their 500 ms deadline. Native read-only registry/ticket observations run in bounded, killable child processes so synchronous I/O does not block editing; there is at most one child per projection/detail lane, with no child backlog. Timed-out Git may retain stale prior data. Unavailable current-ticket verification clears details and current identity; Context may label the last verified ID stale, but never uses launch evidence for details or association. Compact status distinguishes `ticket:unavailable` and verified `ticket:none`. Launch ticket, objective, environment and native association safeguards remain unchanged. Timers, children and overlays are disposed on shutdown or reload; no daemon or external server starts. Ordinary Pi sessions retain their existing unlabeled repository fallback while explicitly showing PA as unavailable, and this managed-Pi contract changes neither ordinary Pi behavior nor historical records.

When current-ticket verification fails, both tabs show the failed check and its time. A deadline names the last step Pi observed, if available; it does not prove what caused the delay. Pi checks again automatically. After a successful check, the most recent failure remains labelled **Last failed verification** for the same deployment and checkout. Review it in the sidebar rather than treating the compact `ticket:unavailable` status as evidence that the association was removed. No historical failure affects a fresh verified ticket or verified `none`.

## Git Context Panel

In an ordinary TUI session with the trusted `pi-pa` package installed, or in a managed foreground `ppa deploy` TUI session, press Alt+G or run `/pa-git-context` to toggle the same dedicated Git overlay. It uses the exact shared Alt+I geometry: top-right anchor, 68% terminal width, 42-column minimum width, 90% maximum height, and a one-column right margin. The Git overlay stays hidden below 120 terminal columns (Context separately supports 100). Escape or Alt+G hides it. Panel and selector rendering is ANSI/Unicode-aware and bounded to the width Pi supplies, including at 40, 80, 119, 120, and 160 columns. The first Alt+G data row is `Path: <ctx.cwd>` in every pending, ready, stale, and named failure state. It shows every printable character of the exact Pi execution `ctx.cwd` unchanged; C0, DEL, and C1 terminal-control scalars are represented as inert printable lowercase `xNN` escapes so Path remains one terminal-safe line. This display encoding does not change Path's meaning: it still identifies the exact `ctx.cwd` used as the CWD for Git collection, not a canonicalized repository root.

While the panel has focus, press `r` to open the reference selector. It contains concrete local branches and remote-tracking branches already present in the clone. Symbolic remote `HEAD` aliases, tags, commit SHAs, and free-form refs are excluded. Up/Down moves, Enter selects, and Escape cancels; cancellation returns focus to the open panel. Selection immediately changes the visible reference and shows `loading (pending collection)`; the actual Git collection can remain deferred by the 10-second limiter. The choice is written atomically under the current execution worktree's guarded Pi project configuration directory at `<execution-worktree-root>/<CONFIG_DIR_NAME>/pa-git-context.json` (normally `<execution-worktree-root>/.pi/pa-git-context.json`) with owner-only file permissions. The canonical repository root is not used as the persistence root for a linked-worktree session. Temp creation, replacement, and cleanup stay relative to one validated open configuration-directory identity; replacing the lexical `.pi` path immediately before temp creation therefore cannot redirect data or cleanup into the replacement target. If the runtime platform cannot provide the guarded descriptor-relative primitive, persistence fails closed before creating a temp file. If persistence otherwise fails, the prior valid panel state remains visible. This approved project-local file is an observable side effect and can make the worktree appear untracked or modified. The extension never edits `.gitignore` or `.git/info/exclude`. Missing or malformed state is ignored safely. A concurrently replaced config path, non-canonical repository path, symlinked configuration directory, symlinked state file, or other canonical path escape is rejected or remains bound to the previously validated directory without reading, creating, replacing, or removing a file in an external target.

A valid saved selection is restored in an independent Pi session. If no valid saved ref exists, resolution is exactly: the locally detected default branch, local `develop`, locally present `origin/develop`, then `unavailable`. A missing saved ref follows that fallback without rewriting the state file; fallback is never persisted as if the user selected it.

The panel keeps the committed comparison and working-tree summary separate. For the committed comparison, the collector finds the selected reference's merge base with `HEAD`, then displays:

- active and reference branch names;
- the newest 10 commits from `merge-base..HEAD`, each with short hash, subject, author, and ISO date, plus exact total and truncated counts;
- aggregate committed insertions/deletions; and
- the first 20 deterministically sorted committed file rows, plus exact total and truncated counts.

A distinct `Unstaged Changes` section follows in ready and retained-stale snapshots. It runs exactly `git diff --numstat -z --find-renames --`, which compares the working tree with the index. The section is tracked-only: it excludes staged-only changes and untracked files, while a file with both staged and unstaged edits contributes only its working-tree-versus-index delta. It shows explicit aggregate values such as `Diff: +0 -0`, explicit shown/total values such as `Files: 0/0 shown`, and a truncation count when applicable. Aggregates and totals cover every parsed unstaged row before display truncation; the first 20 deterministically sorted unstaged rows are bounded independently from the 20 committed rows.

Both file sections use the same summary-only row semantics. Rename rows render as `old → new`, binary rows render as `binary`, deletion counts remain visible, and NUL-delimited Git output preserves spaces, tabs, Unicode, and newline-capable paths before control characters are made single-line for display. No patch hunks or changed-line content enter the snapshot or panel.

Collection starts on first open and is requested after reference changes and eligible tree/turn events. Requests are coalesced so no more than one refresh starts per 10,000 ms; reference selection updates the visible pending state immediately, while the cadence can defer the requested collection start. One complete collection attempt, including both committed and unstaged queries, has one 2,000 ms total deadline, not a separate deadline per Git command. The panel names `non-git`, `detached-head`, `unborn-head`, `missing-ref`, `missing-merge-base`, `git-error`, `timeout`, and `unavailable` states. An initial failure shows no invented branch, commit, diff, file, or unstaged data. If a successful snapshot already exists, a later timeout or Git error retains the whole prior committed-and-unstaged snapshot and visibly marks it `stale` with the cause. This recovery snapshot also survives the immediate selected-reference pending state: if its cadence-deferred attempt times out or returns a Git error, the prior successful snapshot reappears as stale. Shutdown, session replacement, and `/reload` cancel selectors, dispose cadence timers, hide overlays, and reject late results or overlay handles from the old session.

Runtime collection invokes Git directly without a shell or string interpolation. Its read-only argv are exactly:

- `git rev-parse --path-format=absolute --show-toplevel`;
- `git rev-parse --verify HEAD^{commit}`;
- `git symbolic-ref --quiet --short HEAD`;
- `git for-each-ref --format=%(refname)%00%(symref) refs/heads refs/remotes`;
- `git merge-base <enumerated-full-reference> HEAD`;
- `git rev-list --count <merge-base>..HEAD`;
- `git log -z --max-count=10 --format=%h%x00%s%x00%an%x00%aI <merge-base>..HEAD`;
- `git diff --numstat -z --find-renames <merge-base>..HEAD --`; and
- `git diff --numstat -z --find-renames --`.

The variable reference is selected only from enumerated local or remote-tracking refs, and the range is built from Git's validated merge-base object ID. The panel never fetches, so remote-tracking choices reflect only local clone state; it never checks out, switches, stages, adds, commits, resets, mutates the index/worktree, or intentionally writes under `.git`.

RPC mode can emit the `PA Git context requires TUI mode.` warning but opens no custom component. JSON and print modes also open no component; because those modes have no UI, they do not display the warning.

## Compatibility, Reuse, and Collisions

The external-Pi minimum for source development is Pi 0.84.4 with Node.js 22.19.0 or newer. That is not a prerequisite or fallback for packaged PPA. The question, todo, status, and overlay implementations adapt the MIT-licensed Pi 0.80.8 examples `examples/extensions/question.ts`, `todo.ts`, `status-line.ts`, and `overlay-qa-tests.ts`; that number identifies the adapted example source, not the supported Pi runtime floor. Comments in the source identify intentional PA changes.

An ordinary session can load unrelated extensions that also register `question`, `todo`, `/pa-context`, `/pa-git-context`, Alt+I, or Alt+G. Pi keeps duplicate extension commands and assigns numeric invocation suffixes in load order (for example, `/pa-git-context:1` and `/pa-git-context:2`). For duplicate extension shortcuts, Pi emits a collision diagnostic and the later-loaded shortcut wins; an allowed built-in shortcut conflict is also diagnosed, while a restricted built-in shortcut cannot be overridden. Remove, disable, or reorder the conflicting ordinary-session extension when deterministic routing is required. The selector's plain `r` binding applies only while the Git panel is focused.

Alt+I and `/pa-context` remain independent from Alt+G and `/pa-git-context`: toggling or cleaning up one PA panel does not invoke or dispose the other. Ordinary PPA deployments also load user/project extensions through [normal Pi discovery](#managed-deployments); conflicting tools or shortcuts retain Pi's diagnostics. Protected reviews keep explicit-only extension loading.

### Agent Context

In the editor of a managed foreground `ppa deploy` terminal session, press **Alt+A** or run **`/pa-agent-context`**. Agent Context uses the same top-right layout as Git Context and requires at least **120 columns and 12 rows**. Below that size an open panel is hidden and does not capture keys; an attempt to open it suggests resizing or using [`ppa sessions`](live-session-inventory.md). Ordinary standalone Pi, background deployments and non-TUI sessions do not collect through this panel.

- **Up/Down** moves through the list. **Enter** opens the selected row's details; use **Up/Down** to scroll and **Escape** to return.
- **r** reads a fresh inventory, clears the previous rows and resets the selection. Closing the panel discards late results. Nothing polls in the background.
- **Escape** from the list or **Alt+A** from either view closes only Agent Context, preserves the editor draft and returns focus to the previous Pi component. PA Context (Alt+I) and Git Context (Alt+G) remain separate.

The list sorts the verified current Pi process first, when identified, then by project and scoped location. It spans the same reachable local HerdR sessions and verified non-HerdR processes as `ppa sessions`. A `[current Pi]` marker requires fresh process identity evidence, not a matching label, folder or focus flag. Details distinguish HerdR-reported activity/focus, verified process liveness, and recorded registry status. Enter only shows details: it never changes the focused HerdR pane, sends input, or starts or stops a session.

## Immutable Sources, Licenses, and Updates

`packages/pi-pa/extension-sources.lock.json` is the canonical source record. It contains exactly two records with upstream version, repository, 40-character commit, source and entrypoint paths, source-tree SHA-256, MIT license path/digest, and bundle name:

| Bundled source | Immutable commit | Reviewed version |
| --- | --- | --- |
| `proper-base` from `proper-pi-extensions` | `859feb321ec81d773beea379d28e21d0b7d0c8c0` | 0.5.0 |
| `pi-vimmode` | `52bd6ac5e905157ac46ec15c120b7d0cc61a62df` | 0.9.0 |

`packages/pi-pa/THIRD_PARTY_NOTICES.md` records the eligible source attribution. Each output copies only the selected MIT text(s), emits only selected plugin sections in its installed `THIRD_PARTY_NOTICES.md`, and generates `dist/pi-extension/vendor/provenance.json` without a timestamp. Selected provenance retains the exact reviewed commit, source digest, license, and license digest from the lock; a neither-selected output has empty selected-source and source arrays. The build performs no source fetch or package installation. It still validates both eligible source checkouts and fails before TypeScript compilation or Pi startup when a gitlink, checkout, URL, source digest, package version/license, or license digest is absent or drifted. Initialize a checkout with `git submodule update --init --recursive` before building.

To update either upstream, use a separate approved ticket: review the upstream diff and license; move only the relevant gitlink to an exact commit; update its version and digests in the lock record; keep the source tree clean; run `node packages/pi-pa/scripts/validate-extension-sources.mjs`; refresh the pnpm/Nix dependency hash only when dependency inputs require it; then run the focused composition/lifecycle tests and the full repository, Nix store, setup/isolation, secrets, and diff suites. Never point the lock at a branch, fetch at runtime, or edit vendored source locally.

## Failure Diagnostics

Foreground deployments run Pi through a Node pseudo-terminal. Keyboard input,
terminal resize, and SIGINT are relayed to the child, while terminal output is
shown live. On settlement, PPA removes its input, resize, and signal listeners,
restores the prior terminal raw mode, and pauses stdin only when attaching PPA's
input listener started the stream flowing. An already-flowing or already-paused
caller-owned stdin state is preserved. This ownership-aware restoration lets the
wrapper exit naturally after child-exit evidence and cleanup even when its parent
keeps the stdin writer open; PPA does not force termination with `process.exit()`.

### Expected startup diagnostics

Ticket-branch materialization probes the **exact local ref** with Git's
`show-ref --exists`, capturing only that optional probe's stderr. Its documented
exit status 2 means absent; every lookup/invocation failure is still an error,
and a present ref must resolve to a commit. Only a planned absent branch can be
created at the approved base. Missing materialized branches are not recreated.
Required-ref and checkout diagnostics keep their existing presentation. A Git
version without `--exists` fails closed rather than guessing absence.

PPA also omits this one expected **presentation** line for a fresh Pi **1.0.4**
launch, only when `<uuid>` is the exact allocated session UUID:

```text
Warning: No project session found with id '<uuid>'; creating a new session with that id.
```

The foreground PTY and managed pipe/background runner use the same bounded
startup gate, derived from spawn/resume intent and the successful runtime-version
probe, not environment flags or session-file existence. The gate recognizes at
most one complete first line; ANSI controls and CRLF are normalized only in its
comparison view. It closes on any nonmatching complete line, pipe stdout event,
the 4096-byte cap, EOF, or a match, flushing unknown/incomplete bytes unchanged.
It adds no timer, retry, version probe or child process. JSON stdout is never
filtered. Resume warnings, wrong UUIDs, other/unknown versions (including the
supported 0.84.4 development dependency), near matches and later/duplicate output
remain visible. Older background configs without startup context pass through.

Original bytes remain in the existing `pi.log`/structured diagnostic sinks under
their existing bounds, audit, retention and access policies. This is not log
redaction: the warning is omitted only from terminal presentation and managed
stderr failure summaries. Session arguments, persisted identity, history,
nonzero process status, cleanup, admission and checkout policy are unchanged.
The regression fixtures are not evidence of live Pi UAT.

### Pi content preservation and shadow audit

Pi-owned content filtering is otherwise disabled. Foreground output and Pi-originated
`pi.log`, `pi-output.jsonl`, activity records, terminal-status sidecars, registry
diagnostics, and failure paths preserve protected values, credential-shaped
text, credential-named fields, and reasoning metadata such as signatures or
encrypted content. Operators must therefore treat every Pi deployment artifact
and rendered Pi stream as potentially sensitive. This behavior has no feature
flag or automatic restoration; changing it requires a separate approved change.
Existing numeric sink bounds remain unchanged: normalized activity bodies are at
most 500 characters, and terminal and failure diagnostics are at most 2,000
characters. Artifact retention and access controls remain in force, and
filtering owned by shared `pa-core` or other runtime adapters is unchanged.

Pi runs the detector rules removed from the output path in shadow mode. Every
configured-value, credential-shaped text, credential-named key, bearer, `sk-`
value, reasoning-signature, and encrypted-content match is appended once per
observed Pi surface occurrence to
`$PA_DEPLOYMENT_DIR/pi-redaction-audit.jsonl`. Each schema-version-1 record
contains `schemaVersion`, ISO `timestamp`, `deploymentId`, `surfaceId`, stable
`ruleId`, `originalLength`, `matchedText`, and `truncated`. `matchedText` is
limited to 2,000 JavaScript string characters and each UTF-8 JSONL record is at
most 16,384 bytes. The file is created lazily on the first match and remains mode
`0600` after creation and every append; a zero-match deployment creates no file.
Because records intentionally retain the matched text, operators must protect
this audit with the same care as all other Pi artifacts. The original sink
receives its content before audit persistence. Audit creation or append failure
emits at most one non-sensitive warning of at most 2,000 characters per failing
deployment-local sink, and never changes output, blocks the session, or feeds the
warning back through detection. The audit covers
Pi terminal output, logs, structured output, activity, terminal sidecars,
deploy/background/native-host diagnostics, extension diagnostics, and todo
persistence diagnostics. It does not alter non-Pi runtimes or shared `pa-core`
policy.

The trusted PA extension writes each terminal `agent_end` result to an atomic,
permission-restricted `pi-terminal-status.json` side channel in the deployment
directory. Foreground supervision consumes this structured status instead of
trying to parse rendered TUI output. Wrapper settlement is controlled by PTY
exit or process-disappearance evidence plus resource cleanup, independently of
whether rendered Pi output is valid JSON, non-JSON terminal text, a differently
shaped JSON value, or a recognized activity event. Activity normalization and
persistence remain observability paths; recognized activity is not a prerequisite
for wrapper termination.

PPA reports failure for a non-zero Pi process exit or `stopReason: "error"`, even
if Pi exits with status 0. The original terminal error is retained within the
existing activity and diagnostic bounds. A normal terminal stop with exit status
0 remains successful.

Foreground failure paths use one exact-once cleanup state machine. Persistence
and terminal relay errors, timeouts, and interrupts request termination, wait
for the PTY exit event, escalate from SIGTERM to SIGKILL after a grace period,
and restore input listeners and raw mode before settling. The terminal registry
marker is emitted exactly once.

## Migration

Replace every team- or mode-level `runtimes` block with flat mode fields. Use
both fields for an explicit pair, for example `provider: openai` and `model:
openai/gpt-6.1-sol`, or omit both to use the selected adapter default. Run
`ppa deploy <team> --validate` after migration; partial pairs and removed maps
are rejected with their YAML paths.

Existing `ppa deploy` users can run `ppa pi setup` once at the desired scope. Existing Pi settings and packages are retained. To move from global to project-local registration, run `ppa pi setup --local`, verify with `ppa pi status --local`, then run `ppa pi remove` globally if the global registration is no longer wanted.

For the editor-default migration, choose one constructor combination above, rebuild the consumer, and rerun `ppa pi setup` only if the installed package path changed. Selecting neither does not delete editor state; it only removes editor bundles, import mappings, and registrations from that package output. Re-enabling a plugin in a later build reuses its existing user-owned state.

## System Pi recovery and rollback

- If Pi is missing, make the installed `pi` available on the launching
  process's PATH. Run `command -v pi`, `pi --version` and `ppa pi preflight`
  in that environment. PA does not download or switch to another host.
- If preflight reports an incompatible registry addon, check which Node
  runtime the system Pi wrapper invokes. Restore a compatible Pi and
  Node combination and rerun preflight before retrying.
- Launch uses the first `pi` on PATH. A project's `node_modules/.bin/pi`
  can shadow your installation while native preflight and teardown discovery
  prefer executables outside `node_modules`. Put the intended system Pi
  directory first, check `command -v pi`, then run `ppa pi preflight` and
  launch from the same shell with that PATH.
- The PA extension still enforces tool and read policy. Preflight checks
  version and registry access only. System Pi cannot supply private host
  proof, so the protected native Builder Manager and its direct and delegated
  phases are unavailable. Interactive Rogue-One and Builder implement sessions
  no longer write optional selected-host capability launch records.
- Preserve the original generation, config, deployment records and Pi
  session files before an upgrade. A session tied to a previous private
  host cannot silently switch to a PATH-based host. Restore its original
  generation for eligible resumes. Never edit the recorded host binding.
  Reconcile an interrupted deployment before repeating a launch.

## Troubleshooting

- `Missing ... entrypoint` or source/license drift: initialize recursively with `git submodule update --init --recursive`, confirm both submodules are clean at the commits above, and rerun the validator. Do not repair the mismatch by editing vendor contents.
- `Pi PA extension package path is missing`: reinstall/build pa-platform or use the current packaged `ppa`; inspect the path printed by `ppa pi status`.
- `PA config package path is missing`: set `PA_PLATFORM_CONFIG_DIR` to the existing `pa-platform-config` checkout.
- A selected editor is missing: first inspect the built output with the artifact command above. If its provenance and imports omit the plugin, correct the constructor options and rebuild; runtime settings cannot enable a disabled build. Then confirm `ppa pi status` points at the new store output and run `/reload` or start a new Pi session.
- Vim behavior is unavailable or misconfigured after its artifact is present: run `/vimmode status`, `/vimmode reload`, or `/vimmode off`. In ordinary sessions inspect duplicate editor extensions; managed sessions intentionally load only pi-pa.
- History is not recalled: verify the Pi agent directory, project working directory, file permissions, and the size/bounds above. Prompts over 4,096 characters are intentionally omitted.
- An editor or panel appears duplicated after a change: run `/reload`; if it persists in an ordinary session, inspect extension collisions. Managed reload/lifecycle tests require exactly one composed chain.
- Skills changed but Pi still shows old content: run `/reload`; managed deployments pick up changes on their next invocation.
- Setup says `Already configured`: the two owned paths are already present. Use `ppa pi status` (and the matching `--local` scope) to inspect them.

Every Nix output includes the trusted `pi-pa` entrypoint, selected-only provenance and notices, Node 22 and system Pi Node 24 native addons, runtime-host resources under `$out/share/pa-platform/packages/`, and `ppa.fish` under `$out/share/fish/vendor_completions.d/`. Plugin bundles, import mappings, and MIT license copies exist only for selected plugins; shared dependencies such as `sharp` may remain present when proper-base is disabled.

`bash scripts/nix-store-output-smoke.sh` evaluates all four selections on both `x86_64-linux` and `aarch64-linux`, rejects invalid constructor values, verifies default aliases and the overlay, dry-runs every non-native selection, and builds all four native outputs. It checks exact selected/absent artifacts and reviewed hashes, Node 22 registry load/query/close, system Pi discovery on PATH, missing-host refusal, Node 24 addon/helper preflight, eight managed tools for each selection, both-enabled teardown regression, and the API boundary. Run this smoke with a compatible system Pi available on PATH. It does not include the operator's config checkout or credentials.
