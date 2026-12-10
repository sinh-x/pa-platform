# CPA: Claude Code runtime (PAP-405)

`cpa` runs a PA team/mode as one fresh, foreground Claude Code session and records it in the PA registry
as `runtime: claudecode`, `binary: cpa`. The generic model is in
[runtime-session-wrapper-architecture.md](runtime-session-wrapper-architecture.md); this page is the operator view.

## Use

```bash
cpa deploy <team> [--mode <id>] [--ticket <ID>] [--objective <text>] [--model <claude model>] [--dry-run]
cpa profile [--json]     # what this runtime provides natively, by workaround, or not at all
cpa trust --check        # read-only check for registered repositories and the PA usage directory
cpa trust apply          # preview directories and ask before updating Claude Code's trust state
cpa context [--deployment <id>] [--view context|ticket|git] [--json]
cpa ticket | bulletin | status | registry | repos ...   # shared pa-core commands
```

The session ends the PA deployment by running
`cpa registry complete $PA_DEPLOYMENT_ID --status <success|partial|failed> --summary "<text>"`.
If Claude Code exits cleanly without that, the deployment is recorded as `partial`; a failed or
signalled exit is recorded as `crashed`.

## What a session gets

| Item | How |
| --- | --- |
| Primer (team, mode, objective, repository, bulletins) | `--append-system-prompt-file <deploy dir>/primer.md` |
| Isolation from your personal Claude Code setup | `--restricted`, `--settings`, `--plugin-dir`, `--strict-mcp-config`; the launcher does not change your trust settings |
| Selected PA skills and context command | copied into a per-launch plugin; use `/pa:context [context\|ticket\|git]` for the same read-only views as the CLI |
| Status line | Claude Code asks for current context every five seconds; the second line shares the PA formatter with Pi's footer |
| Activity log | hooks append to `<deploy dir>/activity.jsonl` |
| Session tasks | Claude Code's `TaskCreate`, `TaskGet`, `TaskList`, and `TaskUpdate`; `cpa status <id>` shows the last saved task snapshot during and after a session |
| Conversation record | copied to `<deploy dir>/transcript.claudecode.jsonl` after exit |
| Tool gate | `PreToolUse` hook, fail-closed; denies Claude Code worktree tools and `git worktree` changes |

## Directory trust and task evidence

Launch never writes trust. `cpa trust --check` exits nonzero if any listed path is not trusted.
Close other Claude Code sessions before `cpa trust apply`; it backs up the private Claude Code state
file before changing trust and reports what it read back. `--yes` explicitly skips confirmation.
The check before replacement detects changes it observes, but Claude Code does not share a lock
with this command. If another session later overwrites a trust flag, verify with `cpa trust --check`.

Keep one task in progress, complete dependencies first, and finish or cancel the current task before
moving on. Deleted tasks remain visible as cancelled in PA status. Copying the native list is
best-effort: a read or write failure preserves the last good snapshot and is recorded in activity.

## Choosing the runtime and model

`ppa deploy` and `cpa deploy` always use their own runtime. `pa deploy <team>` is the generic entry: it
picks the runtime, prints the choice, and runs `ppa` or `cpa` with the same arguments.

Runtime for `pa deploy`, first match wins:

1. `--runtime pi|claudecode` on the command line
2. `runtime:` on the selected mode in the team YAML
3. `runtime:` on the team
4. `defaults.runtime` in the platform `config.yaml`
5. `pi`

Model on CPA, first match wins:

1. `--model`
2. `claudecode_model:` on the mode, then on the team
3. the mode's `provider`/`model` pair, only when the provider is `anthropic`
4. `defaults.claudecode.model` in the platform `config.yaml`
5. `PA_CPA_DEFAULT_MODEL`
6. the Claude Code default

A `provider`/`model` pair that names another provider is Pi's setting and is ignored on CPA. Pi keeps
using the pair exactly as before.

```yaml
# teams/coordinator.yaml
runtime: claudecode            # pa deploy coordinator -> cpa
claudecode_model: claude-opus-5-5
deploy_modes:
  - id: coordinate
    provider: openai           # used when this mode runs on ppa
    model: openai/gpt-6.2-sol
```

## Limits in this version

- Foreground only. No `--resume`, `--background`, or `--force`.
- For a non-Builder mode, `cpa deploy <team> --ticket <id> --ticket-worktree` selects an existing physical checkout whose lease and branch match the ticket. If missing, ask Builder Manager to create and link it; CPA never allocates or returns it.
- Selection enables Claude Code's required Bash sandbox and disables unsandboxed retries. It allows the selected checkout, Git metadata needed by Git, deployment output, and Claude's temporary directory. Native file-tool writes are checked separately against the checkout and deployment output. The command guard is not a general shell interpreter or an isolation boundary for operator-entered shell commands.
- Plain interactive modes only. Modes with a workflow profile (document profile or capability policy) need `ppa`.
- `analyst/analyze` runs on CPA as an instruction-only foreground session, under the same conditions as on Pi.
- `rogue-one` runs as a general session when the selected mode's required capabilities are available. General sessions retain selected instructions and record the general-session audit notice. They still require a registered repository and the ordinary Claude Code safety hooks; they do not acquire Builder authority.
- `builder/implement` and `builder/manager` run on CPA as bare Builder sessions (PAP-406). They need `--ticket`.
  Implement works in the ticket's Treehouse checkout under its single-writer lease. Manager starts at the
  canonical root behind the repository write guard; see "Bare Builder operations" in
  [the capability reference](pa-capability-reference.md). `cpa profile` lists what this runtime provides.
- Anthropic models only.
- No additional native PA management tools or agent materialization; the agent uses `cpa` in the shell,
  including `cpa delegate` and `cpa builder-writer` in a Manager session.

## Declaring general modes

Mode configuration defaults to `managed`. For an unprivileged, ticket-optional interactive mode,
configure the session kind and required runtime capabilities in the paired team configuration:

```yaml
deploy_modes:
  - id: direct
    label: Direct
    mode_type: interactive
    session_kind: general
    requires: [config_retention, audit_notice, task_tracking, status_context]
```

Each required capability must be native or emulated in the selected runtime; degraded or unsupported
capabilities block launch before a deployment is created. See `ppa profile --json` and
`cpa profile --json` for the `sessionCapabilities` table. A capability in this table does not grant
access to tools or override their native admission. General modes cannot replace the reserved Builder,
Analyst, Requirements, or repository-setup routes and do not run through the Agent API.

An undeclared `rogue-one` mode retains its existing behavior with a deprecation notice. The
`rogue_one` registry field and `rogue-one-config` paths retain their historical names. The config
owner can add `session_kind` and `requires` to the paired schema and team config without changing the
registry. CPA still cannot resume or run in the background.

## Environment

| Variable | Purpose |
| --- | --- |
| `PA_CPA_CLAUDE_BIN` | Claude Code binary (default `claude` on `PATH`) |
| `PA_CPA_DEFAULT_MODEL` | Model when neither `--model` nor the mode selects an Anthropic model |
| `PA_CPA_PERMISSION_MODE` | Passed as `--permission-mode` |
