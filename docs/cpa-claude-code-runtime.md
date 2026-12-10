# CPA: Claude Code runtime (PAP-405)

`cpa` runs a PA team/mode as one fresh, foreground Claude Code session and records it in the PA registry
as `runtime: claudecode`, `binary: cpa`. The generic model is in
[runtime-session-wrapper-architecture.md](runtime-session-wrapper-architecture.md); this page is the operator view.

## Use

```bash
cpa deploy <team> [--mode <id>] [--ticket <ID>] [--objective <text>] [--model <claude model>] [--dry-run]
cpa profile [--json]     # what this runtime provides natively, by workaround, or not at all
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
| Isolation from your personal Claude Code setup | `--restricted`, `--settings`, `--plugin-dir`, `--strict-mcp-config`; nothing is written to `~/.claude` except Claude Code's own transcript |
| Selected PA skills | copied into a per-launch plugin, listed as `pa:<skill>` |
| Activity log | hooks append to `<deploy dir>/activity.jsonl` |
| Conversation record | copied to `<deploy dir>/transcript.claudecode.jsonl` after exit |
| Tool gate | `PreToolUse` rejects foreign session calls, Claude Code worktree tools and covered `git worktree` mutations. It does not enforce PA's general command or file-path policy (PAP-414). |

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

## General sessions (PAP-412)

Run `cpa deploy rogue-one --dry-run` to review the selected PAPC mode and primer without starting Claude Code.
Remove `--dry-run` to start a foreground session. The same path supports other PAPC modes declared `session_kind: general`.
A legacy Rogue-One configuration without a declaration remains compatible and prints one notice.

The mode must be interactive, ticket-optional and free of `document_profile` and `capability_policy`.
Set `requires` only for capabilities the mode actually needs. CPA refuses unmet requirements before creating a
launch record and names the missing IDs and the runtimes that provide them. See `cpa profile` for current tiers.

General sessions use PAPC's selected objective and guides and log their launch route in both the primer and activity log.
They start in the authenticated repository or linked checkout without checking its vacancy or taking ownership. A held
checkout can have an active writer; the launch grants no custody or right to modify its work. Ordinary sessions still
check vacancy. CPA writes no Pi-style retained configuration and cannot resume the session through PA.

## Limits in this version

- Foreground only. No `--resume`, `--background`, `--force`, or `--ticket-worktree`. The Agent API does not start general sessions.
- Ordinary interactive, general, and bare Builder sessions are supported. Document profiles and workflow capability policies need `ppa`.
- `analyst/analyze` runs on CPA as an instruction-only foreground session.
- `builder/implement` and `builder/manager` run on CPA as bare Builder sessions (PAP-406), not general sessions. They need `--ticket`.
  Implement works in the ticket's Treehouse checkout under its single-writer lease. Manager starts at the
  canonical root behind the repository write guard; see "Bare Builder operations" in
  [the capability reference](pa-capability-reference.md). `cpa profile` lists these separate Builder capabilities.
- Anthropic models only.
- No in-session PA tools, status views or agent materialization yet; the agent uses `cpa` in the shell,
  including `cpa delegate` and `cpa builder-writer` in a Manager session.

## Environment

| Variable | Purpose |
| --- | --- |
| `PA_CPA_CLAUDE_BIN` | Claude Code binary (default `claude` on `PATH`) |
| `PA_CPA_DEFAULT_MODEL` | Model when neither `--model` nor the mode selects an Anthropic model |
| `PA_CPA_PERMISSION_MODE` | Passed as `--permission-mode` |
