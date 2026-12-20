# Configuration Reference

Schemas and defaults for the configuration files and environment variables consumed by PPA and its shared Agent API server. All defaults and resolution order documented here are derived from `packages/pa-core/src/config.ts`, `packages/pa-core/src/paths.ts`, `packages/pa-core/src/repos.ts`, `packages/pa-core/src/health/score.ts`, and `packages/pi-pa/src/adapter.ts`.

> **Source of truth:** `packages/pa-core/src/config.ts`, `packages/pa-core/src/paths.ts`, `packages/pa-core/src/repos.ts`, `packages/pa-core/src/types.ts`, `packages/pa-core/src/health/score.ts`, `packages/pi-pa/src/adapter.ts`.
> **Last updated:** 2026-08-13

## Table of Contents

- [Config Directory & Resolution Order](#config-directory--resolution-order)
- [config.yaml](#configyaml)
  - [Schema](#configyaml-schema)
  - [Defaults](#configyaml-defaults)
  - [Example](#configyaml-example)
- [repos.yaml](#reposyaml)
  - [Schema](#reposyaml-schema)
  - [Defaults](#reposyaml-defaults)
  - [Example](#reposyaml-example)
- [health.yaml](#healthyaml)
  - [Schema](#healthyaml-schema)
  - [Defaults](#healthyaml-defaults)
  - [Example](#healthyaml-example)
- [Team Config Files (teams/*.yaml)](#team-config-files-teamsyaml)
- [Environment Variables](#environment-variables)
  - [Paths & Dirs](#paths--dirs)
  - [Server Lifecycle](#server-lifecycle)
  - [Runtime / Adapter](#runtime--adapter)
  - [Deployment Context (injected by adapters)](#deployment-context-injected-by-adapters)
  - [Provider/model defaults and overrides](#providermodel-defaults-and-overrides)
  - [Command Resolution](#command-resolution)
  - [Status Wait](#status-wait)
- [Resolution Priority Summary](#resolution-priority-summary)

---

## Config Directory & Resolution Order

The platform looks for user configuration under a single config directory. `repos.yaml` and `health.yaml` are read relative to this directory; `config.yaml` (the main user config) lives directly inside it.

**Config directory resolution** (`getConfigDir()` in `paths.ts`):

1. `PA_PLATFORM_CONFIG` env var — if set, used verbatim (after `~` expansion).
2. Default: `~/.config/sinh-x/pa-platform`.

The main user config path is `<configDir>/config.yaml` (`getUserConfigPath()`). `repos.yaml` is searched in (`candidateReposFiles()` in `repos.ts`):

1. `<dirname(config.yaml)>/repos.yaml` (i.e. the same config directory).
2. `~/.config/sinh-x/personal-assistant/repos.yaml` (legacy coexistence).
3. `<platformHomeDir>/repos.yaml` (the bundled platform repo root).

The first existing file wins. `health.yaml` is read from `<configDir>/health.yaml` (`getHealthConfigPath()`).

### Platform home directory

**Platform home** (`getPlatformHomeDir()`) is the root for bundled `teams/` and `skills/`:

1. `PA_PLATFORM_HOME` env var.
2. `config_dir` field in `config.yaml`.
3. Default: the pa-platform package root (three levels up from `paths.ts`), i.e. the bundled checkout.

---

## config.yaml

The main user configuration file. All keys are optional; the file may be absent (defaults are applied).

### config.yaml Schema

```yaml
# Root directory for bundled teams/ and skills/ (overrides platform package root)
config_dir: string  # optional, ~-expandable path

# Data directory for runtime state (PID files, logs, primers)
data_dir: string    # optional, ~-expandable path

# Teams directory (overrides <config_dir>/teams)
teams_dir: string   # optional, ~-expandable path

# Skills directory (overrides <config_dir>/skills/global)
skills_dir: string  # optional, ~-expandable path

# Platform-wide defaults
defaults:           # optional
  runtime: "pi"                              # optional
  pi:                                   # optional
    provider: string                          # optional, Pi routing-preview provider
    model: string                             # optional, Pi routing-preview model

# Provider credentials and model tiers (merged with any <config_dir>/config.yaml)
provider_defaults: # optional
  default_provider: string                    # optional
  default_model: string                       # optional
  providers:                                   # optional
    anthropic:     { base_url?: string, models?: { sonnet?, opus?, haiku? } }
    minimax:       { base_url?: string, models?: { sonnet?, opus?, haiku? } }
    openai:        { base_url?: string, models?: { sonnet?, opus?, haiku? } }
    deepseek:      { base_url?: string, models?: { sonnet?, opus?, haiku? } }
    "ollama-cloud": { base_url?: string, models?: { sonnet?, opus?, haiku? } }
    factory:       { api_key?: string, base_url?: string }
```

### config.yaml Defaults

| Field | Default | Notes |
|-------|---------|-------|
| `config_dir` | (platform package root) | Used to locate bundled `teams/` and `skills/` |
| `data_dir` | `~/.local/share/pa-platform` | Overridable by `PA_PLATFORM_DATA` |
| `teams_dir` | `<platformHome>/teams` (or `<config_dir>/teams` when `config_dir` set) | Overridable by `PA_PLATFORM_TEAMS` |
| `skills_dir` | `<platformHome>/skills/global` (or `<config_dir>/skills/global`) | Overridable by `PA_PLATFORM_SKILLS` |
| `defaults.runtime` | (unset) | Generic `pa run` uses this local runtime preference (`pi` or `claudecode`), or Claude Code when unset |
| `defaults.pi_model` | (unset) | Native `provider/model` for tracked Pi runs |
| `defaults.{pi,claudecode,codex}_reasoning_effort` | (unset) | Default effort for the named tracked runtime, below CLI, mode and team |
| `defaults.require_tracked_pair` | `false` | Require both a resolved model and a reasoning level for tracked runs; see [configured pairs](../tracked-reasoning-effort.md#always-start-tracked-sessions-with-a-model-and-reasoning-level) |
| `defaults.claudecode_model` | (unset) | Anthropic model for tracked Claude Code runs |
| `defaults.codex_model` | (unset) | Native model ID for tracked Codex runs; Codex chooses when unset unless PA requires a pair. See [Tracked Codex sessions](../codex-tracked-run.md) |
| `defaults.pi` | (unset) | Legacy Pi group for routing preview; tracked runs need both fields when using it |

### Tracked run model preferences

Use the optional fields `pi_model`, `claudecode_model` and `codex_model` under PAPC `defaults:`, at team level, or on an individual `deploy_modes:` entry. For example, this mode needs no separate `provider:` or `model:` for tracked runs:

```yaml
deploy_modes:
  - id: analyze
    label: Analyze manually
    pi_model: openai-codex/gpt-6.2-astra
    claudecode_model: claude-fable-5-2
```

`pa run`, `ppa run`, `cpa run` and `cxpa run` use the explicit PA flag first, then the selected mode (including the team's default mode), the team, and finally the selected runtime's global preference. If absent throughout, the agent uses its native settings unless `require_tracked_pair` is enabled. Each new invocation reads the selected PAPC `config.yaml` (`config_dir` or `PA_PLATFORM_HOME`) and the local user config. A local model preference replaces the entire external model selection (provider and model are not combined across files). Effort is independent: a local model can use a PAPC effort default, and vice versa. Model preferences don't select the runtime.

For compatibility, a tracked Pi mode can still use a complete `provider`/`model` pair; legacy `openai` selects `openai-codex`. New `pi_model` provider IDs are literal (`openai` and `openai-codex` are different). Legacy `defaults.pi.{provider,model}` and `defaults.claudecode.model` also work. At each level the dedicated field wins. Keep any legacy fields still needed by **managed deploy**; this contract changes tracked runs only.

Optional PAPC catalog (illustrative IDs, not production defaults):

```yaml
model_aliases:
  pi:
    openai-codex: { fast: gpt-example }
    deepseek: { fast: deepseek-example }
  claudecode:
    anthropic: { quick: sonnet }
```

Fish completes `--model` from this offline catalog. `pa run pi --model deepseek/fast` and `ppa run --provider deepseek --model=fast` select the same pair. An unqualified collision stops before checkout or session creation. `cpa run --model quick` selects `sonnet`; CPA has no `--provider` option. Native IDs remain usable. To bypass PA aliases and defaults, put native selectors after `--` (e.g. `ppa run -- --model fast`); do not also supply a PA model/provider. Neither completion nor preview verifies account access or changes future runs.

To try the contract, point an isolated local config at a PAPC fixture, add `defaults.pi_model`, `defaults.claudecode_model` or `defaults.codex_model` there, and inspect `ppa run --dry-run`, `cpa run --dry-run` or `cxpa run --dry-run`. A dry run writes its normal preview files but starts no agent. Remove the fixture selections to restore native fallback; no install, catalog discovery, or profile edit is part of lookup.

### Tracked run reasoning effort

Set `reasoning_effort` on an ordinary team or on a mode in `deploy_modes:`. It is
independent of the model preference. For a lower-priority global default, set
`defaults.pi_reasoning_effort`, `defaults.claudecode_reasoning_effort`, or
`defaults.codex_reasoning_effort` in `config.yaml`.
See [Reasoning effort for tracked runs](../tracked-reasoning-effort.md) for the
five supported levels, inheritance, one-run overrides, and the strict-profile boundary.

### config.yaml Example

```yaml
config_dir: ~/git-repos/sinh-x/tools/pa-platform-config
data_dir: ~/.local/share/pa-platform

defaults:
  runtime: pi
  pi:
    provider: ollama-cloud
    model: ollama-cloud/deepseek-v4-pro

provider_defaults:
  default_provider: ollama-cloud
  default_model: ollama-cloud/deepseek-v4-pro
  providers:
    "ollama-cloud":
      models:
        sonnet: ollama-cloud/deepseek-v4-pro
        opus: ollama-cloud/deepseek-v4-pro
        haiku: ollama-cloud/qwen3-coder-next
    factory:
      api_key: ${PA_FACTORY_API_KEY}
      base_url: https://factory.example.com
```

> **External config merge:** When `config_dir` is set, the platform also reads `<config_dir>/config.yaml` and merges its `provider_defaults` (the main user config takes precedence). This lets provider credentials live in a separate repo while the user config overrides individual fields.

---

## repos.yaml

Registers the git repositories the platform manages (for ticket project prefixes, CWD-aware board scoping, and branch creation).

### repos.yaml Schema

```yaml
repos:                           # required top-level map
  <key>:                         # repository key (e.g. "pa", "avodah")
    path: string                 # required, ~-expandable absolute repo path
    description: string          # optional
    prefix: string               # optional, ticket-prefix (e.g. "PA", "AVO")
    mainBranch: string           # optional, default "main"
    developBranch: string        # optional, default "develop"
    featureBranchPattern: string # optional, default "feature/<ticket>-<topic>"
```

### repos.yaml Defaults

| Field | Default | Notes |
|-------|---------|-------|
| `featureBranchPattern` | `feature/<ticket>-<topic>` | Constant `DEFAULT_BRANCH_PATTERN` in `repos.ts` |
| `mainBranch` | `main` | Used by `branch validate` to identify base branches |
| `developBranch` | `develop` | Base branch for `branch create` |
| `prefix` | (none) | Required for project resolution and CWD-aware board scoping |

### repos.yaml Example

```yaml
repos:
  pa:
    path: ~/git-repos/sinh-x/tools/personal-assistant
    description: Personal Assistant monorepo
    prefix: PA
    mainBranch: main
    developBranch: develop
    featureBranchPattern: feature/<ticket>-<topic>
  avodah:
    path: ~/git-repos/sinh-x/avodah
    prefix: AVO
  pa-platform:
    path: ~/git-repos/sinh-x/tools/pa-platform
    prefix: PAP
```

> **Project resolution** (`resolveProject`): accepts the exact key (`pa`), the prefix case-insensitively (`PA`), or the repo path basename (`personal-assistant`). CWD-aware resolution (`resolveProjectFromCwd`) runs `git rev-parse --show-toplevel` and matches against registered repo paths.

---

## health.yaml

Optional configuration for the health scoring system. Absent file → all defaults apply. Parse failures also fall back to defaults.

### health.yaml Schema

```yaml
weights:                         # optional, per-category weights (0 disables a category)
  deployments: number           # default 20
  agents: number                 # default 20
  tickets: number                # default 20
  compliance: number            # default 20
  schedules: number              # default 10
  infrastructure: number         # default 10

thresholds:                      # optional, score-label thresholds
  healthy: number                # default 80 (score >= this → "healthy")
  warning: number                # default 60 (score >= this → "warning"; below → "unhealthy")
```

### health.yaml Defaults

| Field | Default | Notes |
|-------|---------|-------|
| `weights.deployments` | 20 | Constant `DEFAULT_WEIGHTS` in `health/score.ts` |
| `weights.agents` | 20 | |
| `weights.tickets` | 20 | |
| `weights.compliance` | 20 | |
| `weights.schedules` | 10 | |
| `weights.infrastructure` | 10 | |
| `thresholds.healthy` | 80 | |
| `thresholds.warning` | 60 | |

**Score computation:** Weighted average of per-category scores (categories with weight ≤ 0 are excluded). Per-category score = `100 - 15*<fails> - 5*<warns>`, clamped to `[0, 100]`. Overall label uses the configured thresholds.

### health.yaml Example

```yaml
weights:
  deployments: 30
  agents: 20
  tickets: 20
  compliance: 15
  schedules: 10
  infrastructure: 5

thresholds:
  healthy: 85
  warning: 65
```

---

## Team Config Files (teams/*.yaml)

Team configs live in the teams directory (resolved via `getTeamsDir()`; see [Paths & Dirs](#paths--dirs)) as `<team>.yaml`. The `example.yaml` file is skipped. The full schema is defined by the `TeamConfig`, `Agent`, `DeployMode`, `Hierarchy`, and `SkillEntry` types in `packages/pa-core/src/types.ts` (see [Data Models](./data-models.md)). Key fields:

```yaml
name: string                # required, team name
description: string         # optional, defaults to ""
instruction: docs/team.md   # optional, required at launch if present
objective: string           # team fallback, defaults to ""
model: string               # optional, default model for the team
default_mode: string        # optional, default deploy mode id
timeout: number             # optional, legacy planning budget (not deployment lifetime)
global_docs: [string]       # optional, memory docs injected into primers
terse_mode: boolean          # optional, enable terse prose
variables: {string: string} # optional, template variables
context:                    # optional
  organization: string
  notes: string
agents:                     # optional, defaults to []
  - name: string            # required
    role: string            # required
    instruction: string     # optional
    skill: string           # optional
    model: string           # optional
hierarchy:                  # optional
  "team-manager": { role?: string, participates_in?: "all" | [string] }
  agents: [{ name: string, role?: string, participates_in?: "all" | [string] }]
deploy_modes:               # optional, list of deploy modes
  - id: string              # required
    label: string           # required
    mode_type: "housekeeping" | "work" | "interactive"  # optional
    objective: string       # optional
    agents: [string]        # optional, subset of agents
    skills: [{ name: string, "inject-as": "global-skill" | "shared-skill" | "reference" }]  # optional
    solo: boolean           # optional
    model: string           # optional; must pair with provider when either is set
    provider: string         # optional; must pair with model when either is set
    timeout: number          # optional
    global_docs: [string]   # optional
    project_guides:         # optional, selected only for the resolved repository key
      pa-platform: [string]
    require_ticket: boolean  # optional, require a ticket for deploys in this mode
```

`deploy_modes[].provider` and `deploy_modes[].model` are the only runtime
selection fields. They must both be present or both be absent; absent values
select the chosen adapter's documented default. Team-level or mode-level
`runtimes` blocks are removed and cause validation to fail with their YAML path.

`deploy_modes[].project_guides` maps canonical repository keys from `repos.yaml`
to guide paths. Only the list matching the execution plan's resolved key is
injected.

### Shared team instructions

In the active configuration home, save this ordinary team as `teams/sample.yaml`.

```yaml
name: sample
description: Review changes against the source.
instruction: docs/team.md
objective: Check the request.
default_mode: a
deploy_modes:
  - id: a
    label: Plan
    objective: Check the plan.
  - id: b
    label: Implementation
    objective: Check the implementation.
    agents: []
```

Save the following Markdown as `docs/team.md` under the same home.

```markdown
Read the source before drawing conclusions.
pa status
Run `pa status` to inspect progress.
Use `{{RUNTIME_ADAPTER}} status` for this session.
GIT_PAGER=cat git status --short
Record the evidence for {{TICKET_ID}}.
```

Mode `b` overrides the default `a`. Only the selected objective appears,
falling back to the team objective when the mode omits it. The caller's
task stays separate. A nonblank description appears once in Team, followed
by the shared instruction before roles and guides. Omitting `instruction`
disables lookup. Existing guide-only teams such as Reviewer need no migration.

Both modes here are agentless. With team agents defined, omitting mode
`agents` selects all, a list selects those names and `[]` selects none.
An agent's own `instruction` supplies only its selected role. Reusing the
team file there preserves the role label and emits the body once at team
scope. The same rule covers matching normalized guide paths. Equal text in
another file remains distinct. Avoid symlink aliases and sharing this path
with a file objective or inline skill, which can block composition.

Use a relative `.md` path under `teams`, `skills`, `docs`, `primers`, `policies`,
`contracts`, `scripts` or `workflows`. Use ASCII letters, digits, underscores,
dots and hyphens in up to 16 slash-separated components (1,024 characters
total). Empty, `.`, `..` and `.git` components, absolute paths, null and blank
values are invalid. Use the physical home path, with no symlink in the home
or file path. Choose a nonsensitive regular file with one hard link, at most
1,048,576 bytes inclusive.

`deploy --validate` and the authorized configuration API check the reference
and file metadata. Launch additionally needs a stable, readable, nonblank
UTF-8 body that remains nonempty after rendering. See the
[tracked example and recovery steps](../tracked-run-capabilities.md#check-the-sample-team)
and [deployment selection rules](../runtime-neutral-config.md#team-content).

Repository execution always uses the exact root selected from `repos.yaml`.
Admission class is derived from the team for every configured mode:
`requirements/*` is read-only and bypasses Git status/lease access,
`builder/*` is exclusive per canonical root, and other teams are non-locking.
Dirty foreground builders receive an intent/re-read contract; dirty background
builders reject before spawn. PPA enforces this lifecycle; unsupported runtime
selections reject before allocation or spawn for every team. Deploy force is
advertised only by PPA, recovers only
stale or malformed builder ownership, and does not bypass other guards. Implementation may proceed
on the exact ticket branch, or create/check out that branch only from clean
`develop` when `develop` equals `origin/develop`. Dirty or drifted `develop`,
detached HEAD, release branches, and unrelated branches stop unchanged before
project mutation or child launch.

See [Data Models](./data-models.md) for the full `TeamConfig` / `DeployMode` / `Agent` field reference.

---

## Environment Variables

### Paths & Dirs

| Variable | Default | Used by | Description |
|----------|---------|---------|-------------|
| `PA_PLATFORM_CONFIG` | `~/.config/sinh-x/pa-platform` | `paths.ts`, `config.ts` | Config directory root (where `config.yaml`, `repos.yaml`, `health.yaml` live) |
| `PA_PLATFORM_HOME` | (platform package root) | `paths.ts`, `config.ts` | Platform home (bundled `teams/` + `skills/` root); overridden by `config_dir` in `config.yaml` |
| `PA_PLATFORM_DATA` | `~/.local/share/pa-platform` | `paths.ts`, `config.ts` | Data directory (PID files, logs, primers) |
| `PA_PLATFORM_TEAMS` | `<platformHome>/teams` | `paths.ts`, `config.ts` | Teams config directory |
| `PA_PLATFORM_SKILLS` | `<platformHome>/skills/global` | `paths.ts`, `config.ts` | Skills directory |
| `PA_AI_USAGE_HOME` | `~/Documents/ai-usage` | `paths.ts` | Root for `deployments/`, `tickets/`, `bulletins/`, `trash/`, `signal/`, `sessions/`, `daily/`, `knowledge-base/`, `sinh-inputs/`, `agent-teams/` |
| `PA_PLATFORM_SKILL_ROOTS` | (unset) | `skills/index.ts` | Colon-separated extra skill scan roots appended after the built-in skills dir and `config.yaml#skills_dir`; empty segments are ignored, non-existent paths are filtered out |
| `PA_REGISTRY_DB` | `<deploymentsDir>/registry.db` | `paths.ts`, `registry/` | Deployment registry SQLite database path |

### Server Lifecycle

| Variable | Default | Used by | Description |
|----------|---------|---------|-------------|
| `PA_MAX_SESSIONS` | `3` | `session-hub.ts` | Maximum concurrent WebSocket sessions; invalid/non-positive values fall back to default |
| `NO_COLOR` | (unset) | `board.ts` | When set, disables colored board output |

### Runtime / Adapter

| Variable | Default | Used by | Description |
|----------|---------|---------|-------------|
| `PA_MAX_RUNTIME` | 3600 if no higher-priority input | `deploy/planning-budget.ts` | Planning budget in seconds; inherited launcher value is a fallback after explicit and PAPC values. A new deployment receives the resolved value in its own environment. Not a kill timer or a finite-authority input |

### Deployment Context (injected by adapters)

These keys are rendered into the `<deployment-context>` primer block by both retained runtime adapters. The full key list is defined by `PA_ENV_KEYS` in `packages/pa-core/src/primer/index.ts`:

| Variable | Description |
|----------|-------------|
| `PA_DEPLOYMENT_ID` | Current deployment id (e.g. `d-abc123`) |
| `PA_DEPLOYMENT_DIR` | Per-deployment workspace directory |
| `PA_ACTIVITY_LOG` | Path to `activity.jsonl` for the deployment |
| `PA_TEAM` | Team name for the deployment |
| `PA_MODE` | Deploy mode id |
| `PA_TICKET_ID` | Associated ticket id (if any) |
| `PA_REPO` | Exact runtime repository path selected by the shared execution plan. For authenticated PPA linked-worktree launches this is `worktree_root`; canonical identity remains in deployment `repo_root` and immutable plan/lease evidence. |
| `PA_WORKTREE_ROOT` | Exact physical execution worktree. Equals `PA_REPO` for authenticated PPA linked-worktree launches. |
| `PA_PROVIDER` | Model provider (if any) |
| `PA_MODEL` | Agent model (if any) |
| `PA_TEAM_MODEL` | Team-level model (if any) |
| `PA_AGENT_MODEL` | Agent-level model (if any) |

`PA_DEPLOYMENT_ID` is also read by `evaluate --record` as the default evaluator deployment id.

### Provider/model defaults and overrides

Each adapter owns its fallback; defaults do not cross-inherit. Flat mode values and CLI `--provider`/`--model` overrides are resolved before adapter mapping. The legacy `--team-model` flag is accepted as a warning-emitting alias for `--model` until PAP-147; `--agent-model` is rejected pending PAP-148.

Pi uses an explicit CLI pair, then the flat mode provider/model pair, then PPA's Pi default (`openai-codex` / `gpt-6.1-sol`). Supported Pi providers still use the selected host's provider and credential configuration. API routing previews do not start deployments.

### Command Resolution

Used by `schedule`/`remove-timer` to determine the pa command invoked by systemd units (`defaultPaCommand()` in `schedule.ts`):

| Variable | Description |
|----------|-------------|
| `PA_COMMAND` | Full command override (highest priority) |
| `PA_CORE_BIN` | Full command override (second priority) |
| `PA_BIN` | Directory containing the `pa` binary (resolved as `<PA_BIN>/pa`) |
| (fallback) | `pa-core` |

### Status Wait

| Variable | Default | Used by | Description |
|----------|---------|---------|-------------|
| `PA_STATUS_WAIT_TIMEOUT` | (unset → wait indefinitely) | `status.ts` | Explicit wait-command-only timeout; integer between 60 and 7200 seconds. It never stops the deployment |

---

## Resolution Priority Summary

**Config directory** → `PA_PLATFORM_CONFIG` → default `~/.config/sinh-x/pa-platform`.
**Platform home** → `PA_PLATFORM_HOME` → `config.yaml#config_dir` → platform package root.
**Data dir** → `PA_PLATFORM_DATA` → `config.yaml#data_dir` → `~/.local/share/pa-platform`.
**Teams dir** → `PA_PLATFORM_TEAMS` → `config.yaml#teams_dir` → `<config_dir>/teams` (when `config_dir` set) → `<platformHome>/teams`.
**Skills dir** → `PA_PLATFORM_SKILLS` → `config.yaml#skills_dir` → `<config_dir>/skills/global` (when `config_dir` set) → `<platformHome>/skills/global`.
**AI usage home** → `PA_AI_USAGE_HOME` → `~/Documents/ai-usage`.
**Registry DB** → `PA_REGISTRY_DB` → `<deploymentsDir>/registry.db`.
**Max sessions** → `PA_MAX_SESSIONS` → `3` (invalid → default).
**Provider/model** → CLI `--provider`/`--model` (or warning alias `--team-model`) → selected flat `deploy_modes[]` pair → selected adapter default and compatibility fallback (see [Provider/model defaults and overrides](#providermodel-defaults-and-overrides)).
**Ordinary planning budget** → `--timeout` (or API `timeout`) → selected PAPC `deploy_modes[].timeout` → PAPC team `timeout` → inherited launcher `PA_MAX_RUNTIME` → 3,600 seconds. The winning value must be a positive safe whole number of seconds; an invalid winner stops the launch instead of falling through. The deployment-local `PA_MAX_RUNTIME`, primer and registry `effective_timeout_seconds` show that value. Pi foreground, background, ordinary resume and evaluator deployments are not stopped by it. Finite tool/command, reviewed-authority, lease, status-wait, startup and cleanup budgets remain independent.
**Health config** → `<configDir>/health.yaml` (parse failure → defaults).
**Repo registry** → `<configDir>/repos.yaml` → `~/.config/sinh-x/personal-assistant/repos.yaml` → `<platformHome>/repos.yaml` (first existing file).

All defaults and resolution orders above are derived from the pa-core source linked in each section; no values were invented.
