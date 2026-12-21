# Runtime-Neutral Configuration

`pa-core` owns shared configuration parsing, state, Agent API routes, and server lifecycle behavior. Runtime adapters provide runtime-specific spawning, deploy hooks, model/provider resolution, and tool descriptions.

Team YAML files are active shared configuration and should remain structurally compatible with the frozen PA team YAMLs. Existing mode IDs and fields such as `provider` are preserved in the team files for compatibility and migration traceability.

## Registered Repository and Branch Contract

Every deployment resolves a repository key or exact configured path to one
immutable execution plan before primer generation or runtime spawn. Normally,
when `--repo` is omitted, PA infers identity from the registered checkout or a
nested directory within it and executes at that configured root. Explicit
non-registered paths, aliases, independent clones, and linked-worktree paths
fail before runtime spawn with a bounded corrective diagnostic.

PPA has a Pi-only CWD exception. PAP-195 supersedes PAP-162's linked-worktree
prohibition only for this authenticated omitted-`--repo` PPA path. With `--repo`
omitted, an invocation from an exact physical linked-worktree root or descendant
may execute in that existing
worktree when its physical root appears in the primary checkout's exact
`git worktree list`, its physical Git common directory maps to exactly one
registered primary repository, and its `.git` forward/reverse metadata is consistent.
`repo_root` remains the registered primary trust anchor; `worktree_root`,
`PA_REPO`, `PA_WORKTREE_ROOT`, `repositoryCwd`, memory/project access, Git
snapshots, registry `repo`, and Pi process CWD use the authenticated linked
worktree. Canonical evidence is compared only with the registered key/root pair;
runtime evidence is compared only with `worktree_root`. Explicit `--repo` key or
primary-path input still selects the primary root unless PPA explicitly requests
selection-only `--ticket-worktree` as described below. Symlink aliases, malformed or
forged metadata, independent clones, stale worktree entries, ambiguous
common-directory matches, and unrelated repositories remain rejected.

### PPA selection-only ticket worktrees

`ppa deploy <non-builder-team> --ticket <id> --ticket-worktree` opts into an
existing checkout from canonical repository CWD. Optional `--repo` is a
registered key or exact canonical-root identifier, not a worktree path. The
ticket project, exactly one full `materialized` branch/base/HEAD tuple, one
existing deterministic-holder Treehouse lease, and physical linked Git identity
must agree. Status inspection retains the 15-second/1-MiB bounds. Selection
performs no allocation/return, branch action, ticket write or protected
slot/permit/lineage/mutation/borrower acquisition.

Immutable `ticketWorktreeSelection` is separate from `TreehouseLaunchEvidence`.
It preserves canonical `repoKey`/`repoRoot` while all execution, project/memory,
Pi CWD, `PA_REPO`/`PA_WORKTREE_ROOT`, deployment-context `cwd`/`repo` and registry
`repo` roots use the exact worktree; registry `repo_root` remains canonical.
Registry branch state/base/HEAD evidence does not imply builder correlation.
There are no builder authority or return rights and no new team/tool permissions.

This explicit option adds read-only ticket/lease/Git/owner inspection even for
`requirements/*`; ordinary omitted-flag requirements admission is unchanged.
Process-verified live builders on the selected checkout allow existing
`read-only` readers but block `non-locking` access. Stale, malformed or ambiguous
owners/borrowers reject without repair, including under `--force`. All evidence
is reread before native preflight/spawn and dry-run finalization. Dry-run spawns
nothing; resume requires the same flag, ticket, prior canonical repository and
physical checkout with fresh current authentication. Selection rejections use
one five-field diagnostic bounded to 2,000 characters. No post-spawn immutable
snapshot or filesystem sandbox is promised.

This is PPA CLI only: builder and Agent API inputs
are excluded. PAPC-038 separately aligns eligible non-builder mode root contracts
in `pa-platform-config`; do not claim broad mode availability until paired
validation passes. PAPC-037 owns worktree-local dependencies/late canonical
reconciliation, with PAPC-031/PAPC-036 related integration policy.

Authenticated Treehouse **builder** ticket launches add lease, ticket, branch, lineage,
slot, and permit evidence to that Pi-only linked-worktree identity contract.
Runtime `PA_REPO`, `PA_WORKTREE_ROOT`, `repositoryCwd`, and the authenticated
Treehouse path all equal the execution worktree. Canonical identity remains
separate in immutable plan `repoRoot`, registry/deployment-context `repo_root`,
and repository lease evidence. PPA rejects missing, canonical-root, relative,
stale, or conflicting Treehouse path evidence before Pi/native-host preflight
or runtime/child spawn. Non-Pi adapters do not gain linked-worktree admission.

Repository admission is mode-aware. Every `requirements/*` mode is `read-only`:
ordinary omitted-flag admission bypasses Git status and repository-lease access even when the checkout is dirty
or a builder owns the same canonical root. Every `builder/*` mode is
`exclusive-builder`. Registered-primary execution retains the existing single
process-verified owner for PPA. Each authenticated PPA linked
worktree instead has two independent physical-Git-dir slots: one orchestrator
slot and one implement slot; every non-orchestrator builder mode uses the
implement slot. Sibling linked worktrees do not block one another. Unsupported
runtime selections fail before allocation or spawn. Other teams remain `non-locking`.

PPA has one narrow positive inheritance exception to builder exclusivity. One
direct **background** Pi `builder/implement` child may borrow the execution slot
of a process-verified, registry-running Pi `builder/orchestrator` parent that
already owns the same canonical repository. Admission requires exact
parent/child deployment identity, repository key/root, ticket-linked feature
branch, launch mode, and complete child launch snapshot. Clean snapshots use the
existing authenticated path. Dirty snapshots require a private consume-once
approval receipt created only by the exact **foreground** parent through the
trusted `pa_dirty_borrow_approval` Pi TUI tool. A parent ID, objective text,
`--force`, or copied environment value is never authority. Ordinary borrowing
on an already-matching ticket branch does not transfer or rewrite the version-1
parent lease. The one primary-root transition described below may replace only
its authoritative Git snapshot before borrower publication.
foreground children, descendants, other modes, and concurrent siblings have no
positive inheritance path. Standalone dirty background builders at the registered primary root remain
rejected. Authenticated linked-worktree PPA foreground and background launches
preserve and admit staged, unstaged, and untracked state; PA admission performs
no branch or worktree lifecycle operation.

A foreground Pi `builder/orchestrator` may also launch at the registered primary
root on clean configured `develop`, perform the existing branch workflow, and
then launch one direct background implement child without redeployment. The
launcher and admission layer never create or switch branches: use `ppa branch
create <ticket> --topic <topic>` when the exact branch is absent, or exact `git
switch <branch>` when it already exists. At child admission, the mutex-held gate
captures the local `refs/remotes/origin/<develop>` HEAD with the initial develop
snapshot and requires those immutable launch-time values to be equal, then
rechecks that the local ref has not drifted; it also requires a clean current branch for the same exact
ticket, both the execution-repository and ticket-project feature patterns, the
same canonical root/worktree/Git directory/common directory, and no conflicting
borrower or slot owner. This check is local-only and never fetches; the operator
must refresh remote-tracking refs before the parent launch when needed.

For an eligible one-way transition, PA atomically replaces the parent's complete
Git snapshot and publishes the borrower with the same branch, full HEAD, raw
porcelain-v2 bytes, counts, entries, summary, and digest. A post-replacement
publication failure restores the prior parent evidence byte-for-byte and leaves
no borrower. An existing branch may have a different clean HEAD from develop.
Linked worktrees, dirty or unsynchronized bases, dirty targets, detached or
unrelated branches, pattern/ticket disagreement, physical identity drift, and a
second branch transition remain fail-closed. Already-matching primary and linked
worktree branches continue through ordinary borrowing with byte-identical parent
evidence.

Snapshot evidence retains the raw complete
`git status --porcelain=v2 --untracked-files=all -z` byte stream as Base64, its
decoded record/path set (including rename sources), record counts, branch, full
HEAD, and a SHA-256 over length-prefixed branch/HEAD/status bytes. The bounded
human summary is display-only. Before approval, every current status path must
be classified as active-ticket produced or preserved; planned additions must be
unique exact nonexistent repository-relative paths with no glob syntax. The TUI
shows one numbered complete list and explicit **Approve preserve-and-continue**
and rejection choices. Cancel, non-TUI mode, partial/unrelated classification,
malformed evidence, drift, replacement, replay, and timeout fail closed.

The approval receipt and borrower evidence are separate atomic mode-`0600`
files, each at most 65,536 bytes, and are serialized under the existing
repository mutex. Receipt consumption precedes borrower publication, so 50
contenders still admit exactly one. Protected capabilities, receipt IDs,
approval references, borrower tokens, and raw digests never enter primers,
ordinary background config, registry/activity/session output, completion
artifacts, or diagnostics. Pi transfers lease/borrower secrets only through a
separate protected mode-`0600` handoff file, rejects links/malformed/oversized
handoffs, and deletes it on consumption or failure.

The borrower records its process fingerprint, resolved 60–7,200 second timeout,
and exact approved paths. Every terminal path captures the complete final Git
snapshot under the mutex and clears only matching borrower evidence. A branch or
path outside the approved set produces failed containment while preserving all
work for a fresh decision. A normal foreground or background orchestrator waits
until the child exits, bounded by the child's timeout plus 5,000ms cleanup, and
never releases while a process-verified borrower remains. If the parent dies
first, the live borrower continues to exclude normal and forced PPA
acquisition; recovery is possible only after its PID/start fingerprint no longer
matches. Matching finalization retains a live parent's byte-identical lease and
releases a stale matching parent lease; repeated finalization is idempotent.
Inherited-admission failures include `Condition`, `Source`, `Reason`,
`Correction`, and `Resume Action`, are bounded to 2,000 JavaScript characters,
and redact private evidence before bounding.

The dedicated dirty-direct-borrower configuration ticket is a dependency
boundary only: config-only or paired configuration UAT does not prove runtime
admission. Runtime acceptance must pin its exact merged `develop` SHA and
independently pass lifecycle, mismatch, and 50-contender gates; no unmerged
candidate SHA is represented as merged proof.

PPA requirements handoff is separately plan-first. Requirements runs at the
canonical read-only root and records only repository key/root, exact ticket,
approved full base SHA, exact feature branch, `planned` state, and `create`
action. It has no requirements-time builder checkout/worktree/lease
prerequisite and performs no checkout lifecycle or branch action. The trusted
PPA builder/orchestrator launcher reserves one of four repository ticket
permits, acquires or reuses and authenticates the distinct Treehouse checkout,
performs only the matching ordinary-Git create/select action, persists
correlation evidence, projects runtime `PA_REPO` and `PA_WORKTREE_ROOT` to that
checkout while retaining canonical `repo_root`, and then spawns implementation.
Parented children, dirty-borrow approval, and background runners authenticate the
execution-scoped environment against registry and lease roots rather than
inferring canonical identity from `PA_REPO`. One active lineage is allowed per
repository/ticket; duplicate or fifth-ticket admission rejects
before mutation or spawn. Matching PA finalization never returns the checkout;
only Sinh/operator may approve that separate action. The paired gate pins
merged PAPC-024 commit `d82429b9f88efadba5ddafa1829e250f5731ad02` and rejects
primers that restore a requirements-time checkout prerequisite. Treehouse is
Pi/PPA-only, and config evidence does not prove PAP-189 runtime enforcement or
grant post-cap/fourth-cycle authority.

Builder admission captures branch, HEAD, staged/unstaged/untracked counts, and a
bounded porcelain summary without mutating Git. A dirty foreground builder may
launch with that evidence and receives a mandatory intent/re-read contract before
agent-initiated Git or project-file mutation. A standalone or otherwise
non-exception dirty background builder, including REST's background default,
rejects before runtime spawn and leaves no owned lease.
Builder ownership uses `.git/pa-repository-mutation.lease.json`; ownership operations
are serialized by a crash-releasing OS advisory lock. `deploy --force` may quarantine
stale or malformed evidence, but never overrides a process-verified live owner or
bypasses identity, sensitive-input, ticket, or runtime guards. Recovery diagnostics
use `ppa repository quarantine --repo <key> --expected-evidence <identity>` instead
of a raw file move; that operation locks, re-reads, rejects live or replacement
evidence, and publishes a unique no-clobber quarantine path. Dry-run, list-modes,
and validate do not mutate lease state.

Before implementation edits, determine the exact ticket branch and apply this
branch gate:

| Registered checkout state | Outcome |
|---|---|
| Already on the exact ticket branch | Proceed. |
| Clean `develop`, equal to `origin/develop`, exact ticket branch absent | Create the exact ticket branch from `develop`, then proceed. |
| Clean `develop`, equal to `origin/develop`, exact ticket branch present | Check out the exact ticket branch, then proceed. |
| Dirty `develop` | Stop unchanged. |
| `develop` ahead, behind, or diverged from `origin/develop` | Stop unchanged. |
| Release branch or unrelated branch | Stop unchanged. |
| Detached HEAD | Stop unchanged. |

The create and check-out outcomes are the only branch mutations authorized by
this gate. Every stop occurs before project-file mutation or child launch; do
not stash, reset, repair, relocate, or select another checkout. Platform-level
builder ownership prevents a second live builder from reaching runtime spawn on
the same canonical root.

The primer contains exactly one authoritative `## Additional Instructions`
section. CLI/evaluator overrides appear there; the configured team or mode
objective remains under `## Objective`. Mode-level project guides use a
`project_guides` map keyed by canonical repository key:

```yaml
deploy_modes:
  - id: implement
    project_guides:
      pa-platform:
        - docs/pa-platform-agent-guide.md
```

## Team content

Tracked Pi, Claude Code and Codex share [team selection](api/configuration.md#shared-team-instructions)
with supported Pi and Claude Code deployments, including dry runs. Try
`ppa deploy sample --mode b --dry-run` or `cpa deploy sample --mode b --dry-run`
where admitted. Codex supports tracked run only. Configuration grants no
tools, permissions or new routes.

Guides follow team, mode, then matching project order. Deploy uses the
selected repository key. Tracked Codex resolves it when project guides
are configured. Ordinary tracked Pi and Claude Code supply no such key.
Inactive modes and other project entries contribute no guides.

Required team text bypasses optional guide filters. Its headings nest
inside Team and fenced examples stay intact. The 1 MiB input check leaves
existing profile budgets and final delivery limits in force, including
Pi deploy's 16 MiB transport limit. A preview can succeed before transport
fails. A retained selection uses its captured revision, even if the live
file changes. Missing or invalid pinned inputs block delivery or resume.
Preserve earlier effects, including any managed start event, and have the
deployment owner reconcile them before retry.

## Flat Runtime Configuration

Active team YAML has one runtime-neutral schema: each `deploy_modes[]` entry may
set flat `provider` and `model` fields. The fields must be supplied together or
omitted together. Team-level and mode-level runtime maps are removed and are
rejected with the offending YAML path; they must not be added to active config.

```yaml
name: builder
description: Build team
objective: "..."
deploy_modes:
  - id: implement
    label: Implement
    provider: openai
    model: openai/gpt-6.1-sol
```

An intentionally provider/model-absent mode delegates both values to the
selected adapter's documented default. A provider-only or model-only mode is
invalid and fails before spawn. `ppa deploy builder --validate` parses every
mode and reports the configured/default pair counts.

### Resolution precedence and adapter boundaries

The shared resolver combines explicit CLI values with the selected flat mode
pair: `--provider` and `--model` (with deprecated `--team-model` as the model
alias) take precedence over `deploy_modes[].provider` and
`deploy_modes[].model`, then the selected adapter supplies its default for an
absent pair. A single CLI field may combine with the other field from the mode
or adapter default. The adapter then validates/maps the pair and returns one
immutable effective result used for command arguments, environment, activity,
dry-run output, and registry metadata.

| Adapter | Default and mapping boundary |
|---|---|
| ppa | Defaults to `openai` / `openai/gpt-6.1-sol`, normalized for Pi as `openai-codex` / `gpt-6.1-sol`; incompatible pairs warn and fall back. |

`--agent-model` is rejected because per-agent overrides belong to PAP-148.
`--team-model` remains a warning-emitting compatibility alias for `--model`
until PAP-147 removes it. Warnings identify incompatible pairs and the
command-facing fallback, and pass the existing diagnostic redaction checks.

Managed deployments run on Pi or Claude Code; Codex runs only through `pa run`. This section covers the Pi model pair. A missing pair uses the PPA default, not
the operator's Pi-local model. Use `ppa serve` for shared Agent API services;
start or continue an eligible deployment from the CLI, not the API.

Shared team YAML and mode objectives should describe the task rather than
assuming tools absent from the selected Pi session.

Mode objective files under the operator config repo's `teams/<team>/modes/*.md`
are active configuration. `pa-core` reads them during primer generation and
applies template variables such as `{{TODAY}}`, `{{DEPLOY_ID}}`, and
`{{TEAM_NAME}}`.

Examples belong under `docs/examples/`, not under active config directories.

Use `pa-core serve` for the Agent API server lifecycle. Adapters provide deployment execution hooks; they should not own the server lifecycle.

Team YAML and mode objective files should not require adapter-specific tools directly. Runtime-specific tool guidance is injected by `pa-core` primer generation from the active adapter's runtime metadata.

Mode objective files under the operator config repo's `teams/<team>/modes/*.md` are active configuration. `pa-core` reads them during primer generation and applies template variables such as `{{TODAY}}`, `{{DEPLOY_ID}}`, and `{{TEAM_NAME}}`.

Examples belong under `docs/examples/`, not under active config directories.

## Operator Config Directory

Normal operator deployments should use `config_dir` from `~/.config/sinh-x/pa-platform/config.yaml` as the PA configuration base:

```yaml
config_dir: ~/git-repos/sinh-x/tools/pa-platform-config
```

With `config_dir` set, PA resolves active configuration from that base by default:

- Team YAML: `<config_dir>/teams/*.yaml`
- Team objectives, agent instructions, and managed global docs referenced as `teams/...`, `skills/...`, or `docs/...`: `<config_dir>/<reference>`
- Shared injected skills: `<config_dir>/skills/global/<skill-name>/SKILL.md`

`PA_PLATFORM_HOME`, `PA_PLATFORM_TEAMS`, and `PA_PLATFORM_SKILLS` remain supported as explicit test or development overrides. Prefer `config_dir` for normal operator use so `ppa teams`, `ppa deploy`, deploy routing, and validation see the same file tree.

Manual migration for Sinh/operator setups:

1. Create the external config base, for example `~/git-repos/sinh-x/tools/pa-platform-config`.
2. Copy or update active config in that base: `teams/`, `skills/`, and any managed `docs/` references you rely on.
3. Set `config_dir` in `~/.config/sinh-x/pa-platform/config.yaml` to the external base.
4. Run `ppa teams` to confirm team discovery reads the external `teams/` directory.
5. Run `ppa deploy builder --validate` to catch missing objectives, instructions, global docs, or shared skills. Validation reports the reference, context, attempted resolved path, and team config path.
6. Run a dry-run such as `ppa deploy requirements --mode analyze --dry-run` and inspect the generated primer if you need to confirm injected skills and instructions came from the external base.

The pa-platform source repository no longer stores active `teams/` or `skills/` directories. Keep operator configuration changes in the external config repo, and keep source-code changes in pa-platform.

## Automatic Evaluator Launch Gate

Automatic post-registry evaluator launch instructions in generated primers are gated by `evaluation.auto_launch_enabled`.

Default behavior (disabled):

- If `evaluation.auto_launch_enabled` is missing or `false`, generated primers for non-evaluator teams omit automatic evaluator launch instructions.
- Disabled mode produces zero automatic evaluator deployments and zero evaluator-launch failure events caused by this gate.

Enabled example:

```yaml
evaluation:
  auto_launch_enabled: true
```

When enabled, non-evaluator team primers include post-registry instructions to run background evaluation, and runtime auto-launch paths remain limited to at most one evaluator launch per deployment completion path.

## Orchestration Sub-Deploy Launch Convention (FR-8)

When an orchestrator spawns builder/implement sub-deploys, the launch template SHOULD default to `--background` and SHOULD omit `--provider` (let the team/mode YAML resolve the provider). This keeps sub-deploys detached, non-interactive, and provider-agnostic so the operator's team config is the single source of truth for provider/model.

Canonical template:

```bash
ppa deploy builder --mode implement --background --ticket <id> --objective-file <path>
```

Notes:

- `--background` is the default for orchestrated sub-deploys so the child deployment writes its session id and activity log without blocking the orchestrator's foreground loop.
- Omit `--provider` unless the orchestrator needs to override the flat team-mode `provider` for a specific run. Provider overrides are rare and should be intentional.
- `--ticket <id>` links the sub-deploy to its work item for traceability.
- `--objective-file <path>` supplies the phase objective; the orchestrator writes this file before launching the sub-deploy and the implement agent reads it as the `## User Objective` block of its primer.
- This is a documentation-level convention. Enforcing it inside the orchestrator mode-instruction content is tracked as a separate follow-up (see PAP-110 / OQ-3).

## Project Agent Guide Injection & Primer Signals

`pa-core` primer generation applies three de-noising behaviors to keep primers signal-first and consistent across runtimes. All are implemented in `packages/pa-core/src/primer/index.ts`.

### Placeholder-Template Skip

`global_docs` and selected `project_guides` that are placeholder-only templates are skipped instead of injected, so a primer never carries an unfilled `<project-name>`/`<Convention Title>` guide. When a guide is skipped, the primer lists it as `- <path> (skipped: placeholder-only template)` rather than injecting its body.

A `global_docs` file is treated as a placeholder-only template when **all** of the following hold:

1. It does not contain the force-include comment `<!-- pa: keep-content -->` (this always wins — see below).
2. It contains at least 3 angle-bracket tokens matching `<[A-Za-z]...>` (e.g. `<Convention Title>`).
3. Any one of: it self-identifies as a template (a `# Template:` heading or a `> **Template:**` blockquote — the colon is required, so a prose title like `# Template Engine Conventions` does NOT self-identify); OR it has no Markdown headings; OR every heading contains a placeholder token.

Author controls (place either comment anywhere in the guide body):

| Comment | Effect |
|---|---|
| `<!-- pa: keep-content -->` | Force-include — always inject the full body, even if it looks like a placeholder template. |
| `<!-- pa: skip-placeholder-template -->` | Force-skip — always treat the file as a placeholder template and skip it. |

Known limitation (accepted): the token match also matches legitimate generic/HTML angle syntax (`Array<string>`, `<div>`). A heading-less prose doc containing 3+ such tokens can therefore be falsely classified as a placeholder and skipped. Real project guides almost always carry filled headings, so this is a narrow edge; if a genuine heading-less guide is affected, add `<!-- pa: keep-content -->` to force injection.

### Memory-Doc Pointer Mode

Where Pi loads repository memory docs natively, use **path pointers** instead of full re-injected bodies:

```
<memory-doc path="...">
[pointer: loaded natively by <runtime> — see file at this path]
</memory-doc>
```

This keeps large `AGENTS.md` tails out of retained-runtime primers while preserving discoverability.

### Primer Size Signal

Every generated primer ends with a machine-readable size line:

```
<!--pa:primer-size lines=<n> chars=<n> mode=<id> budget=<n> over=<true|false>-->
```

- `lines` / `chars` — the primer's real line and character counts (including the size line itself).
- `mode` — the deploy mode id (or `default`).
- `budget` — the per-mode line budget; `over=true` when `lines > budget`.
- The signal is warning-only — it never blocks or truncates a deployment.

Per-mode line budgets (`PRIMER_LINE_BUDGET`):

| Mode | Budget (lines) |
|---|---|
| orchestrator, analyze | 1200 |
| review, review-auto | 1000 |
| implement | 800 |
| default (unlisted modes) | 1200 |
