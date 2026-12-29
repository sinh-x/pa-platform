# Tracked sessions on Pi, Claude Code and Codex

`pa run pi` (`ppa run`), `pa run claude` (`cpa run`) and `pa run codex` (`cxpa run`) record a session; they do not admit it as a managed deployment. A Manager working in a linked worktree is still a tracked Manager. Do not infer a writer lease, phase owner or authorization to edit from a tool name, branch or team instruction. The [managed Builder reference](pa-capability-reference.md) describes a different launch route. Codex has more limits, described in [Tracked Codex sessions](codex-tracked-run.md).

PA confirms the saved launch before running Codex, including help and feature checks.
If a required check fails, PA keeps the failed deployment and any selected checkout.
No session starts. An unavailable optional feature affects only that feature and its dependents.
A dry run skips these checks and creates no launch record.

Tracking, the tool check, Pi utilities and context views load from the hook
release that the installation selects. The default package selects none. The
session then starts with native permissions, and one warning lists what is
missing. The [release guide](pap-463/hook-releases.md) explains selection,
rollback and moving older settings. The observations below predate this change.

## Starting and delegating

If the selected mode declares `require_ticket: true`, pass `--ticket <ID>` or set `PA_TICKET_ID`. This applies to the default mode too, including during `--dry-run`. The presence check does not look up the ticket. The separate `--ticket-worktree` option still needs an **explicit** ticket ID. It is optional, not a prerequisite for running Builder.

From a running tracked `builder/manager` on a registered repository, `ppa delegate` or `cpa delegate` (`pa delegate` from a Codex Manager) prints a command like:

```sh
cd '/work/project' && pa run claude --team builder --mode implement --ticket TST-1 --ticket-worktree --objective 'Implement phase one'
```

Printing the command starts nothing. The child starts when the operator runs the command or, with `--headless`, when the Manager runs it. The shell command targets the primary checkout even if the Manager started in a linked worktree. The child runtime defaults to the Manager's; override with `--runtime pi`, `--runtime claudecode` or `--runtime codex`. Use `--objective` for a single line of 1–1024 UTF-16 code units, without control characters. Do not put secrets in command lines. `--json` returns the command instead of a shell line. `--headless` prints the background form described below. Managed Managers still print `pa deploy` commands.

## Background Implement from a Manager

`ppa delegate --headless` or `cpa delegate --headless` (`pa delegate --headless` from a Codex Manager) prints the same command with `--headless`. The Manager runs it itself; nobody has to paste it into another terminal:

```sh
cd '/work/project' && pa run claude --team builder --mode implement --ticket TST-1 --ticket-worktree --headless --objective 'Implement phase one'
```

`run --headless` does the normal launch: it checks the options, selects the worktree, writes the primer and records the session. Then it hands the session to a detached supervisor and returns at once:

```text
Deployment: d-1a2b3c (ticket TST-1)
Started in the background: d-1a2b3c. This command returns now; the session keeps running.
Output: ~/Documents/ai-usage/deployments/d-1a2b3c/headless.log
Follow it with: cpa status d-1a2b3c
```

- The runtime runs non-interactively: Pi and Claude Code with `--print`, Codex with `codex exec --approve-for-me --json`. It has no terminal, so nobody can answer a permission question. On Pi and Claude Code your own runtime permission settings decide what it may do. Codex reviews its own approval requests automatically; a slow review can time out and end the run as failed.
- The supervisor records the outcome when the runtime exits, just as a foreground `run` does. On Pi and Claude Code the session's own `registry complete` wins, as usual. On Codex a failed turn, a PA hook denial or an unreadable event stream prevents a recorded success; see [Status and recovery](codex-tracked-run.md#status-and-recovery).
- It refuses a second session of the same team and mode that is still running in the same folder, unless that session is the caller. Records whose process is gone do not count. A registry that exists but cannot be read also refuses.
- `--headless` needs `--team` or `--objective`, and cannot be combined with runtime arguments after `--`.

**For the Manager:** run one Implement at a time per worktree. Do not edit the worktree while it runs. To follow it, use `cpa status <id>` or `cpa registry list`, plus the `headless.log`. When it ends, read its ticket comment and session log and review `git diff <start>..HEAD` before you decide on the next phase. If a reply is lost, check the registry for a running `builder/implement` on the ticket before you start again. A parallel phase needs its own worktree.

## Launch facts interface

Exactly one `## Launch facts` section describes the launch observation, not current state. Team instructions may read it. The runtime never reads it back to make decisions.

| Label | Meaning and possible values |
|---|---|
| `Launch` | Tracked run and adapter (`ppa run` or `cpa run`); no managed admission, writer lease, custody, isolation or native Manager, phase, document or checkout owner. Pi and Claude Code report whether PA requested the tool check. Native permissions still apply. A request does not prove enforcement. Codex shows “tracked Codex” and makes no claim that PA checks tool calls, because PA cannot prove that its hook is trusted. |
| `Working directory` | Directory selected for the child (or preview). |
| `Checkout kind` | `primary checkout`, `linked worktree`, `not a Git repository`, `unknown`. |
| `Primary repository root` | Main checkout path, or `unknown`. |
| `Branch` | Branch name, `detached HEAD`, or `unknown`. |
| `Ticket` | Supplied or inherited ID; `none` if absent. |
| `Ticket worktree` | `not requested`, `reused`, `acquired`; in preview `would reuse` or `would acquire`. Includes the selection warning if a branch switch was not made. Treehouse may retain its ticket lease; that is not PA writer custody. |
| `PA helpers` | Pi utility names, with omitted tools marked; Claude Code: how to use the metadata of `TaskCreate`, or that this session has no task tools. This does not enumerate the runtime's own tools. Codex: the `cxpa task` and `cxpa report` commands. |
| `CLI` | `ppa` or `cpa` and the common ticket, bulletin, registry and delegate commands. Codex: `pa status` and `pa ticket show`. |

Git observations are best effort and bounded. An unreadable checkout does not prevent a session from starting. If the branch matters to an edit, inspect it again immediately before editing.

## Capability checks

**Observed** below means exercised on 2026-12-12 with local 0.1.241 candidate launchers, unless stated otherwise. The runs used disposable ticket stores and actual Pi and Claude Code processes; the attach command inside each process was the installed 0.1.241 CLI. These are not operator acceptance or claims about every runtime profile. **Not observed** means the interface is identified but that interaction was not performed. **Unavailable** names the owner, not a reason to block launch.

The Codex column comes from [the Codex guide](codex-tracked-run.md) and its scripted verifier. **Scripted** means the verifier exercised it with a local stand-in for the model. Live Codex observations below were made on 2026-12-17 with PA 0.1.253 and Codex 0.178.0. Registry access required sandbox approval.

| Capability | Tracked Pi | Tracked Claude Code | Tracked Codex |
|---|---|---|---|
| Track tasks | `todo` (PA utility); observed in the Manager fixture | Native `TaskCreate`, `TaskList`, `TaskGet`, `TaskUpdate`; observed in tracked launch, including creation and update | `cxpa task` in the shell. Observed listing tasks. Updates tested by script. |
| Ask operator | `question` (PA utility); interactive answer not observed in print-mode fixture | Runtime question UI, not a PA tool; interactive answer not observed in print mode | Codex 0.178.0 disables its native question tool in default mode and background runs. A separate session interface accepted a question on 2026-12-17. No native answer was observed. |
| Read ticket | `pa_ticket` or `ppa ticket show`; CLI observed | `cpa ticket show`; observed | `pa ticket show`. Observed via `cpa ticket show`. |
| Create idea | `pa_ticket` or `ppa ticket create`; CLI observed | `cpa ticket create`; observed | `pa ticket create`. Observed via `cpa ticket create`. |
| Comment | `pa_ticket` or `ppa ticket comment --author … --content …`; CLI observed | `cpa ticket comment`; observed with explicit author | `pa ticket comment --author … --content …`. Observed via `cpa ticket comment`. |
| Change ticket status | `pa_ticket` inspect then set-status, or `ppa ticket update --status …`; CLI observed | `cpa ticket update --status …`; observed | `pa ticket update --status …`; not observed |
| Attach saved report | `pa_ticket` `document` preflight/add/resolve for this session's own `reports/*.html` or approved `plans/<slug>/analysis-package.json`, to its worked ticket only (PAP-435; fixture tested, installed session not observed). Operator CLI: `ppa ticket attach <ID> --file <path>`; observed, one non-primary link | Same CLI with `cpa`; observed, one non-primary link | `pa ticket attach <ID> --file <path>`; not observed. `cxpa report resolve` checks an existing link and cannot add one |
| Bulletins | `pa_bulletin` or `ppa bulletin list`; CLI observed | `cpa bulletin list`; observed | `pa bulletin list`; not observed |
| Registry and status | `pa_registry`, `pa_status` or `ppa registry list` / `ppa status`; CLI observed | `cpa registry list` / `cpa status`; observed | `pa registry list` / `pa status`. Observed `pa status` failing inside the sandbox and succeeding with approval because opening the registry writes to it (PAP-454). |
| Record outcome | `ppa registry complete`; observed staged success published after exit | `cpa registry complete`; observed staged success published after exit | `pa registry complete`. Observed staging an outcome. Publication after exit tested by script. |
| Delegate | `ppa delegate`; observed printing from linked worktree | `cpa delegate`; observed printing from linked worktree | `pa delegate`; scripted, prints the command only |
| Ticket checkout | `--ticket-worktree`; tested with fixture Treehouse, not observed with live allocation | Same; not observed with live allocation (operator two-terminal check) | `--ticket-worktree`. Observed in a linked worktree with a live Treehouse lease. |
| Sub-agents | No PA sub-agent helper; profile-specific support not observed | Runtime-owned `Task` tool exposed; launching a sub-agent not observed (not needed for the probe) | No PA sub-agent helper; Codex's own support not observed in a PA session |
| Status display | PA footer / context views; visual display not observed in print mode | PA status line; visual display not observed in print mode | PA task progress in the footer of interactive sessions, when Codex supports it; it fills in when Codex adds its first task, and needs no hook. Not observed. Otherwise use `pa status <id>` from your own terminal |

`PA_RUN_TOOLS=0` omits Pi's four `pa_*` tools; `PA_RUN_UTILITIES=0` also omits Todo and Question. On Pi, neither disables the shell CLI or turns off the shared tool-call safety checks. Claude Code in-session PA tools are unavailable by design (CPA adapter); use `cpa` in the shell.

**Claude task comparison:** on Claude Code 2.1.337, the plain `claude -p /cost` initialization listed `Task` and `TaskStop`, but not `TaskCreate`, `TaskGet`, `TaskList` or `TaskUpdate`. The same print-mode probe under `cpa run` listed all four. PA sets `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` on every tracked launch, also without an eligible hook release, unless the operator has supplied a value. This is a Claude Code switch; recheck it after upgrading.

## Check the sample team

Configure the [two-mode example](api/configuration.md#shared-team-instructions)
in an isolated configuration home. Preview the same task on each adapter.

```sh
pa run pi --team sample --mode b --objective 'Inspect the change' --dry-run
pa run claude --team sample --mode b --objective 'Inspect the change' --dry-run
pa run codex --team sample --mode b --objective 'Inspect the change' --dry-run
```

Inspect each saved `primer.md` for the task, implementation objective,
description and one shared body. Repeat with `--mode a`, then omit the mode.
Both should select the plan objective. The line starting with `pa status`
and the explicit `{{RUNTIME_ADAPTER}}` token use `ppa`, `cpa` and `pa`
respectively. Inline mentions, environment prefixes and unknown tokens
remain literal. Without a ticket, `{{TICKET_ID}}` stays visible.

A bad required file stops tracked run and preview before worktree selection
or session creation. Earlier admission checks and help probes can still run.
Later composition or save failures block dispatch even if a checkout or
deployment directory remains. Preserve those effects for the owner to
reconcile. Ask the configuration owner to repair the selected file, then
repeat the original authorized request. Each fresh launch captures it anew.

The primer test renders the documented inputs in isolation. A saved preview
checks the written selection. Confirm receipt separately from an authorized
live prompt or kickoff. Only a human observation can establish whether the
instructions and recovery guidance were understood.
