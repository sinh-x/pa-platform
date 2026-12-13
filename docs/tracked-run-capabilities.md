# Tracked sessions on Pi and Claude Code

`pa run pi` (`ppa run`) and `pa run claude` (`cpa run`) record a session; they do not admit it as a managed deployment. A Manager working in a linked worktree is still a tracked Manager. Do not infer a writer lease, phase owner or authorization to edit from a tool name, branch or team instruction. The [managed Builder reference](pa-capability-reference.md) describes a different launch route.

## Starting and delegating

If the selected mode declares `require_ticket: true`, pass `--ticket <ID>` or set `PA_TICKET_ID`. This applies to the default mode too, including during `--dry-run`. The presence check does not look up the ticket. The separate `--ticket-worktree` option still needs an **explicit** ticket ID. It is optional, not a prerequisite for running Builder.

From a running tracked `builder/manager` on a registered repository, `ppa delegate` or `cpa delegate` prints a command like:

```sh
cd '/work/project' && pa run claude --team builder --mode implement --ticket TST-1 --ticket-worktree --objective 'Implement phase one'
```

Only the operator running that command starts the child. The shell command targets the primary checkout even if the Manager started in a linked worktree. The child runtime defaults to the Manager's; override with `--runtime pi` or `--runtime claudecode`. Use `--objective` for a single line of 1–1024 UTF-16 code units, without control characters. Do not put secrets in command lines. `--json` returns the command instead of a shell line. Headless delegation is unavailable. Managed Managers still print `pa deploy` commands.

## Background Implement from a Manager

`ppa delegate --headless` or `cpa delegate --headless` prints the same command with `--headless`. The Manager runs it itself; nobody has to paste it into another terminal:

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

- The runtime runs non-interactively (`--print`). It has no terminal, so it cannot ask for tool permissions. Your own runtime permission settings decide what it may do.
- The supervisor records the outcome when the runtime exits, just as a foreground `run` does. The session's own `registry complete` wins, as usual.
- It refuses a second session of the same team and mode that is still running in the same folder, unless that session is the caller. Records whose process is gone do not count. A registry that exists but cannot be read also refuses.
- `--headless` needs `--team` or `--objective`, and cannot be combined with runtime arguments after `--`.

**For the Manager:** run one Implement at a time per worktree. Do not edit the worktree while it runs. To follow it, use `cpa status <id>` or `cpa registry list`, plus the `headless.log`. When it ends, read its ticket comment and session log and review `git diff <start>..HEAD` before you decide on the next phase. If a reply is lost, check the registry for a running `builder/implement` on the ticket before you start again. A parallel phase needs its own worktree.

## Launch facts interface

Exactly one `## Launch facts` section describes the launch observation, not current state. Team instructions may read it. The runtime never reads it back to make decisions.

| Label | Meaning and possible values |
|---|---|
| `Launch` | Tracked run and adapter (`ppa run` or `cpa run`); no managed admission, writer lease, custody, isolation or native Manager, phase, document or checkout owner. PA checks tool commands and file paths before execution; the runtime's own permissions also apply. |
| `Working directory` | Directory selected for the child (or preview). |
| `Checkout kind` | `primary checkout`, `linked worktree`, `not a Git repository`, `unknown`. |
| `Primary repository root` | Main checkout path, or `unknown`. |
| `Branch` | Branch name, `detached HEAD`, or `unknown`. |
| `Ticket` | Supplied or inherited ID; `none` if absent. |
| `Ticket worktree` | `not requested`, `reused`, `acquired`; in preview `would reuse` or `would acquire`. Includes the selection warning if a branch switch was not made. Treehouse may retain its ticket lease; that is not PA writer custody. |
| `PA helpers` | Pi utility names, with omitted tools marked; Claude Code: `no in-session PA tools`. This does not enumerate the runtime's own tools. |
| `CLI` | `ppa` or `cpa` and the common ticket, bulletin, registry and delegate commands. |

Git observations are best effort and bounded. An unreadable checkout does not prevent a session from starting. If the branch matters to an edit, inspect it again immediately before editing.

## Capability checks

**Observed** below means exercised on 2026-12-12 with local 0.1.241 candidate launchers, unless stated otherwise. The runs used disposable ticket stores and actual Pi and Claude Code processes; the attach command inside each process was the installed 0.1.241 CLI. These are not operator acceptance or claims about every runtime profile. **Not observed** means the interface is identified but that interaction was not performed. **Unavailable** names the owner, not a reason to block launch.

| Capability | Tracked Pi | Tracked Claude Code |
|---|---|---|
| Track tasks | `todo` (PA utility); observed in the Manager fixture | Native `TaskCreate`, `TaskList`, `TaskGet`, `TaskUpdate`; observed in tracked launch, including creation and update |
| Ask operator | `question` (PA utility); interactive answer not observed in print-mode fixture | Runtime question UI, not a PA tool; interactive answer not observed in print mode |
| Read ticket | `pa_ticket` or `ppa ticket show`; CLI observed | `cpa ticket show`; observed |
| Create idea | `pa_ticket` or `ppa ticket create`; CLI observed | `cpa ticket create`; observed |
| Comment | `pa_ticket` or `ppa ticket comment --author … --content …`; CLI observed | `cpa ticket comment`; observed with explicit author |
| Change ticket status | `pa_ticket` inspect then set-status, or `ppa ticket update --status …`; CLI observed | `cpa ticket update --status …`; observed |
| Attach saved report | `pa_ticket` `document` preflight/add/resolve for this session's own `reports/*.html` or approved `plans/<slug>/analysis-package.json`, to its worked ticket only (PAP-435; fixture tested, installed session not observed). Operator CLI: `ppa ticket attach <ID> --file <path>`; observed, one non-primary link | Same CLI with `cpa`; observed, one non-primary link |
| Bulletins | `pa_bulletin` or `ppa bulletin list`; CLI observed | `cpa bulletin list`; observed |
| Registry and status | `pa_registry`, `pa_status` or `ppa registry list` / `ppa status`; CLI observed | `cpa registry list` / `cpa status`; observed |
| Record outcome | `ppa registry complete`; observed staged success published after exit | `cpa registry complete`; observed staged success published after exit |
| Delegate | `ppa delegate`; observed printing from linked worktree | `cpa delegate`; observed printing from linked worktree |
| Ticket checkout | `--ticket-worktree`; tested with fixture Treehouse, not observed with live allocation | Same; not observed with live allocation (operator two-terminal check) |
| Sub-agents | No PA sub-agent helper; profile-specific support not observed | Runtime-owned `Task` tool exposed; launching a sub-agent not observed (not needed for the probe) |
| Status display | PA footer / context views; visual display not observed in print mode | PA status line; visual display not observed in print mode |

`PA_RUN_TOOLS=0` omits Pi's four `pa_*` tools; `PA_RUN_UTILITIES=0` also omits Todo and Question. Neither disables the shell CLI or turns off the shared tool-call safety checks. Claude Code in-session PA tools are unavailable by design (CPA adapter); use `cpa` in the shell.

**Claude task comparison:** on Claude Code 2.1.337, the plain `claude -p /cost` initialization listed `Task` and `TaskStop`, but not `TaskCreate`, `TaskGet`, `TaskList` or `TaskUpdate`. The same print-mode probe under `cpa run` listed all four. PAP-423 already sets `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` unless the operator has supplied a value. No new task-tool override is necessary. This is a Claude Code switch; recheck it after upgrading.
