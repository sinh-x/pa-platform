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
| Tool gate | `PreToolUse` rejects foreign session calls, Claude Code worktree tools and covered `git worktree` mutations. This managed gate is separate from the tracked `cpa run` safety check below. |

## Directory trust and task evidence

Launch never writes trust. `cpa trust --check` exits nonzero if any listed path is not trusted.
Close other Claude Code sessions before `cpa trust apply`; it backs up the private Claude Code state
file before changing trust and reports what it read back. `--yes` explicitly skips confirmation.
The check before replacement detects changes it observes, but Claude Code does not share a lock
with this command. If another session later overwrites a trust flag, verify with `cpa trust --check`.

Keep one task in progress, complete dependencies first, and finish or delete the current task before
moving on except for a child transfer. Supply optional positive integers in
`TaskCreate` metadata (`parentId` and `estimateSeconds`). Start the root, move
it to pending with `TaskUpdate`, then start the child. Close the parent separately
after resolving all children. Native metadata delivery needs host verification.
Deleted tasks remain visible as cancelled in PA status. In a managed `cpa deploy` session an
unverified publication withholds timing until the host can prove consistency, and a failed copy keeps
the last good list and is recorded in activity. In a `cpa run` session PA looks at Claude Code's own
list, as described under [Tracked sessions](#tracked-sessions-cpa-run-pap-419). PA cannot change those
tasks. Close or delete a task in Claude Code.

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

## PA status line for Claude Code

`pa run claude` and `cpa run` show the read-only PA status line by default for that launch. Set `PA_RUN_CONTEXT=0` to keep your profile's status line instead. This does not edit your profile or change Claude's tool permissions.

For plain `claude`, you can opt in by setting `statusLine` in your user settings. This example assumes a Nix profile install; use your actual absolute `cpa` path if different.

```json
{
  "statusLine": {
    "type": "command",
    "command": "\"$HOME/.nix-profile/bin/cpa\" context --statusline",
    "refreshInterval": 5
  }
}
```

The status line shows the working directory, Git branch, model, and context-window usage. When PA can verify the deployment location, it also shows deployment context. Otherwise a tracked launch shows local information and marks PA context unavailable. A tracked launch shows its own tasks, or one sentence instead: waiting for the first task, no task tools in this session, or PA cannot read or no longer updates the list. `pa context --view git` also works from an ordinary shell; `--local` selects the current directory explicitly even inside a deployment. [Passive recording](passive-session-recording.md) does not install a status line.

## Tracked sessions: `cpa run` (PAP-419)

`cpa run` starts Claude Code in the current directory and records the session. It applies PA's shared command and file-path safety check per tool call, not managed session rules. `ppa run` does the same for Pi, and `pa run [claude|pi]` routes to either. The shared behaviour lives in `packages/pa-core/src/deploy/tracked-run.ts`; a runtime supplies only its command line and transcript location.

```bash
cpa run --ticket PAP-419 --objective "Continue the thin launch"
cpa run --team builder --mode implement --ticket PAP-419
pa run pi --ticket PAP-419        # the same launch on Pi
cpa run --dry-run                 # show the command; start and record nothing
cpa run -- --permission-mode plan # arguments after -- go to the runtime unchanged
```

`pa run` without a runtime word uses `defaults.runtime` from the PA configuration, or Claude Code when none is set. For tracked runs, set [`claudecode_model`](api/configuration.md#tracked-run-model-preferences) in PAPC at global, team or mode scope. When PA has no model preference, to default to Opus in Claude Code, add `"model": "opus"` to your Claude Code user settings (`~/.claude/settings.json` by default). `pa run claude --model opus` selects Opus for one launch without changing your settings.

[Reasoning effort](tracked-reasoning-effort.md) can be set per team, mode or
launch without modifying your Claude Code settings.

Without `--team`, tracked Pi and Claude Code sessions use `rogue-one`
and its configured model and effort defaults. A bare interactive launch
waits for your first request. A running session with the same team and mode
in the same folder currently blocks a second background launch.

What it does:

- Allocates a deployment ID and folder, writes `primer.md`, and records `started`, `pid` and one terminal event in the registry.
- Adds the selected team's instructions to the primer and shares the mode's skills as `pa:<skill>` in Claude Code and with `--skill` in Pi. Use `--team` to select another team.
- Captures activity in `activity.jsonl`: through the bridge hook in Claude Code and through the tracking extension in Pi. Before execution, both check shell commands and declared path fields, not arbitrary prompt text. A denial records `tool_denied` without the command or path. If the call cannot be evaluated it is blocked; a logging failure does not reverse that decision. Neither adapter rewrites results.
- Records where the runtime keeps the conversation (`claudecode/transcript-path.txt`, `pi/session-file.txt`). The transcript is not copied.
- Saves the session's task list so that `cpa status <id>` shows it during and after the session (PAP-423). Pi saves each `todo` result. For Claude Code, PA looks at Claude Code's own list every second and saves a copy. If PA cannot read the list, `cpa status` and the status line say so and the session continues. See [Claude Code's own list](pap-463/launch-signals.md#claude-codes-own-list).

To measure the `PreToolUse` cost after a build, run `node packages/claudecode-pa/scripts/time-tracked-hook.mjs`. It times 30 fresh Node processes for each of an allowed and a denied call, including JSON transport and activity logging. For local regression review, investigate a p95 over 150 ms on an idle development host. This is a timing target, not a hook timeout or a reason to skip the check.

Claude Code hides its Task tools on some models. `cpa run` therefore sets `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` for the launch. This is an internal Claude Code switch, observed in Claude Code 2.1.337; check that the Task tools still appear after a Claude Code upgrade. If you set the variable yourself, `cpa run` keeps your value. Only `1`, `true`, `yes` and `on` switch the Task tools on, in any letter case and with spaces around them. With any other value, also an empty one, the instructions and `cpa status` say that this session has no task tools.

What it leaves out, compared with `cpa deploy` and `ppa deploy`:

- No registered-repository requirement, managed admission, PA write leases, or configuration snapshot. Without `--ticket-worktree`, it works in any directory, including one that is not a Git repository.
- No isolation from your own setup: your tools, MCP servers, skills, extensions and hooks stay in force. CPA adds the read-only status line for the launch unless you opt out. `ppa run` starts the `pi` on your PATH and adds [standalone session utilities](pi-pa.md#tracked-sessions-ppa-run-pap-419), not the managed `pa_*` tools. Use `ppa` in the shell.
- No worktree or branch restrictions and no task-rule denials.

### Start in a ticket's worktree

```bash
pa run pi --ticket PAP-419 --ticket-worktree
pa run claude --ticket PAP-419 --ticket-worktree
```

Pass the ticket ID explicitly and run from the primary checkout or one of its linked worktrees. PA uses the repository's Treehouse pool and the same `pa:<repo-key>:<ticket>` holder name as Builder. An unregistered repository uses a sanitized primary directory name. Checkout selection grants no exclusive PA write claim.

PA reads the pool first. An unreadable pool or duplicate matches stop selection before any request. PA reuses one matching lease. With no match, a real launch asks Treehouse once, without fetching. Treehouse can reuse an idle slot or create one below the configured limit. No idle slot is required, and capacity is never guaranteed. Before continuing with a new lease, PA checks the holder, path and lease ID against a fresh pool read and verifies the physical checkout.

If the ticket links a local branch and the checkout is clean, PA attempts a normal `git switch`. The switch itself never forces changes or edits ticket metadata. PA can record a branch link separately when verifying a binding. If the worktree is dirty or Git refuses, PA warns and keeps the reported branch. Check it before editing. Without a linked branch, the current branch or detached HEAD is kept.

A successful `--dry-run` shows the matching checkout or uses the primary directory as a placeholder when unassigned. PA saves `primer.md` in a private preview directory. The Claude Code adapter also prepares settings, MCP configuration and plugin files there, including copies of any selected skills. Treehouse status can persist housekeeping repairs. PA makes no lease request or lease change, switches no branch, records no binding, registers no deployment and starts no session. The preview cannot confirm capacity.

#### After a failed or uncertain launch

Preserve the original request, diagnostics, pool observations, operator evidence and all work. A lease can survive a timeout, a failed verification or a later launch failure. Never retry automatically or use return by name or path, cleanup, force, process termination or discarded work as a repair.

Before recovery or retry, the repository and Treehouse owners must verify the physical repository and slot path, holder and lease ID or confirmed absence, PA ticket, branch links and binding history. Check live users, processes, pending activity, uncommitted and untracked files, branch or detached state, HEAD, seeding and hook completion. Recheck for concurrent changes. Stop and reconcile any uncertainty.

- **Request refused.** PA exits with status 1 before deployment registration or session start. The Treehouse request itself exited with a nonzero status other than 127, without a runner error. A second read showed the same slots and leases with no match. This establishes neither the cause nor what happened between reads. The operator must verify the cause and obtain separate authority to correct it. An unchanged full pool can refuse again. Once absence and safety are confirmed, a separately authorized retry repeats admission and selection.
- **Unreadable pool.** A reservation missing its lease ID can block every launch that reads this pool, including other tickets. Unrelated operations that bypass the pool are unaffected. A transient `lock_error` or unavailable status command can look the same. Preserve the slot. The owners must establish the cause, resolve it under separate authority and verify a readable, consistent pool.
- **Valid lease without a PA binding.** Treehouse can persist a lease before a hook finishes or verification fails. Preserve it. The same ticket could reuse it without a request and continue with a binding warning. Neither reuse nor exit creates the missing first row. Another ticket can request its own slot if the pool is readable. Never retry to repair a binding. Ask the repository owner to reconcile preparation and the PA owner to reconcile the binding.
- **Valid bound lease.** Preserve the lease and work. Check preparation and activity even with a binding. After fresh admission, the same ticket can reuse the verified checkout without a request. An identical branchless row stays single. A branch change at exit can add a second row. Owners must resolve conflicts, duplicate matches or unexpected paths before proceeding.

#### Treehouse installation and routine release

PA's Nix package now provides `treehouse` **3.1.8** on PATH. Both `cpa` and `ppa` use that same bundled binary. When upgrading, remove a separate Treehouse package from the same Nix profile or system package list to avoid a `bin/treehouse` collision. Check `command -v treehouse` and `treehouse --version` afterward. Upgrade through Nix, not `treehouse update`.

The lease stays with the ticket on exit. To release it later, first confirm with `treehouse status` that the exact path is still leased to this ticket and no session or unfinished work needs it. From the repository, run `treehouse return <path>` with that exact worktree path only when you intend to release it. Treehouse may terminate lingering processes; do not use return to resolve an uncertain or failed launch.

The outcome is the agent's own `cpa registry complete` (or `ppa registry complete`) when it ran one. Otherwise a clean exit is recorded as `partial` and any other exit as `crashed`. A missing skill, an unbuildable team primer or an unwritable registry is reported and the session still starts.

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
check vacancy. CPA retains the selected configuration for inspection, but cannot resume the session through PA.

## Limits in this version

- Foreground only. No `--resume`, `--background`, or `--force`. The Agent API does not start general sessions.
- For an eligible non-Builder mode, `cpa deploy <team> --ticket <id> --ticket-worktree` selects an existing physical checkout whose lease and branch match the ticket. If missing, ask Builder Manager to create and link it; CPA never allocates or returns it.
- Explicit selection enables Claude Code's required Bash sandbox and disables unsandboxed retries. Native file-tool writes are checked against the checkout and deployment output. The command guard is not a general shell interpreter or a boundary for operator-entered shell commands.
- Ordinary interactive, general, and bare Builder sessions are supported. Document profiles and workflow capability policies need `ppa`.
- `analyst/analyze` runs on CPA as an instruction-only foreground session.
- `builder/implement` and `builder/manager` run on CPA as bare Builder sessions (PAP-406), not general sessions. They need `--ticket`.
  Implement works in the ticket's Treehouse checkout under its single-writer lease. Manager starts at the
  canonical root behind the repository write guard; see "Bare Builder operations" in
  [the capability reference](pa-capability-reference.md). `cpa profile` lists these separate Builder capabilities.
- Anthropic models only.
- No additional native PA management tools or agent materialization; the agent uses `cpa` in the shell,
  including `cpa delegate` and `cpa builder-writer` in a Manager session.

## Environment

| Variable | Purpose |
| --- | --- |
| `PA_CPA_CLAUDE_BIN` | Claude Code binary (default `claude` on `PATH`) |
| `PA_CPA_DEFAULT_MODEL` | Model when neither `--model` nor the mode selects an Anthropic model |
| `PA_CPA_PERMISSION_MODE` | Passed as `--permission-mode` |

## Shared team instructions

For the [two-mode sample](api/configuration.md#shared-team-instructions),
Claude Code renders a line starting with `pa status` as `cpa status`.
The team file preserves “Run `pa status`” inline, while a workflow guide
can rewrite it to “Run `cpa status`”. Use `{{RUNTIME_ADAPTER}}` for an
explicit inline substitution. Check the [tracked preview](tracked-run-capabilities.md#check-the-sample-team)
or inspect the primer from `cpa deploy sample --mode b --dry-run` where admitted.
