# Hook release qualification

Three kinds of evidence are separate. None replaces another.

| Evidence | What it shows | What it does not show |
| --- | --- | --- |
| Source tests | Rules in PA code | Installed files or a real host |
| Isolated installed trial | The built PA commands, supervisor, authority and approved PAPC files work together on six routes | That a real host calls the hook, waits for it or obeys it |
| Live host trial | Behavior of one host version on one route | Other versions or routes |

**Current result:** isolated trials only. Every live row below is open.

## Repeat the isolated trials

The approved PAPC archive is not in this repository. Its SHA-256 is in
`nix/pap-463/papc-d02.json`. Both commands stop when the archive differs.

```sh
corepack pnpm build
node scripts/release/hook-trial.mjs --archive <approved archive> --evidence local.json
PAP463_D02_ARCHIVE=<approved archive> PAP463_HOOK_RECEIPT=receipt.json corepack pnpm nix:smoke
node scripts/release/hook-receipt.mjs --verify receipt.json
```

The trials use a temporary home, registry and authority, and stand-in hosts.
Their approvals have the purpose `isolated-trial`, which an installation
authority refuses. They call no provider.

The Nix command builds the four editor selections, binds each one to its own
authority and runs the whole trial on each. `--verify` evaluates the flake
again, reads the store and compares each package with the local build. Nix also
writes five values into the worktree observer module. The comparison takes the
helper path, version and Git path from the flake and the digest from the helper
file. It refuses any other byte in that module. The command also refuses a
missing selection, a repeated output or captured text in place of a trial.
A new commit changes the package label and path, so verify a receipt from
the same commit and Git state. Without `PAP463_D02_ARCHIVE` the smoke reports `closures=0/4`.

Each trial covers:

* release A on six routes, then PAPC-only release B with identical native definitions
* release C with a wider scope, refused before any import and then allowed after review
* a stuck check, denied by its deadline, then a healthy call
* withdrawal of B and rollback to A while both have running sessions
* a changed byte, missing file, extra file and wrong PA path, each followed by a healthy call
* no eligible release, opt-outs and an orderly end with no held release

## Live trials that remain

Pin the host version, executable SHA-256, PA package, release record and native
definition before the first observation. Use a disposable account profile and
project. Repeat the row after any of them changes.

| Route | Native events to observe | Settings to compare |
| --- | --- | --- |
| Pi interactive | session_start, input, tool_call, tool_result, agent_settled, session_shutdown, tree, switch and fork | PA_RUN_UTILITIES, PA_RUN_TOOLS, PA_RUN_CONTEXT, PA_RUN_EDITORS |
| Pi headless | session_start, tool_call, tool_result, session_shutdown | PA_RUN_UTILITIES, PA_RUN_TOOLS |
| Claude Code interactive | SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, SessionEnd, statusLine | PA_RUN_CONTEXT, CLAUDE_CODE_ENABLE_TODO_TOOLS |
| Claude Code headless | SessionStart, PreToolUse, PostToolUse, Stop, SessionEnd | CLAUDE_CODE_ENABLE_TODO_TOOLS |
| Codex interactive | SessionStart, PreToolUse, status line provider | PA_RUN_CONTEXT, PA_RUN_SESSION_START |
| Codex headless | SessionStart, PreToolUse | None |

For each route, record:

1. **One decision for each call.** Allow an ordinary call. Then name a protected
   file as the second path and confirm that nothing happened first.
2. **Waiting.** Delay the check past its deadline. Confirm the native denial and
   the absence of an effect from outside the hook.
3. **Timing under load.** Measure the shortest time H that the host waits for a
   decision, the longest startup S before PA code runs, and the time needed to
   return a denial. Save them as the `timing` file for `candidate`, as
   `windowMs`, `setupMs` and `marginMs` for each route. Without them PA uses a
   provisional limit of 2,000 ms, which is not a host qualification.
4. **Trust.** Count native prompts for release A and then B. B must cause none.
   Rejecting trust must leave a clear warning and native permissions.
5. **Shell commands in definitions.** Confirm that the host starts the exact
   command and that PA recognizes the process above it.
6. **Resume, fork and nested sessions.** Another launch must receive no tasks or
   objective from this one.
7. **Exit.** Confirm that no PA listener or process remains after a normal end.

A failed or missing row keeps that route unqualified. Do not shorten the table
to make it pass.

Known gaps: Claude Code's task files and its task tool switch are internal, so
recheck both after an upgrade. Codex can continue after some hook failures. A
stand-in host proves neither.
