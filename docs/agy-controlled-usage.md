# Antigravity tracking, previews and saved usage

`pa run agy` starts a tracked Antigravity session. The Nix package includes
`pa-agy` for the same command. Both use the native `agy` binary on PATH and its
existing account and settings. For each preview or launch, PA first checks your
options and settings and looks for the binary. Only then does it ask `agy` for its
model list, once. `pa run agy --help` works without the binary and asks nothing.

## Supported models

PA selects only Neon, Carbon, Hydrogen, Helium and their supported exact
variants: `gemini-4-neon-LEVEL`, `gemini-4-carbon-LEVEL`,
`gemini-4-hydrogen-LEVEL` and `gemini-helium-LEVEL`, where `LEVEL` is `low`,
`medium`, `high`, `xhigh` or `max`. The list can grow or shrink without a PA
update:

- **Other models in the list** are ignored. PA never selects them, also when you
  name one.
- **A missing level** matters only to a request that needs it. A family request
  then uses the highest listed lower level of the same family, and PA says so
  before the Antigravity session starts. An exact variant is never replaced.
- **No listed level at or below the request**, or a missing exact variant, stops
  the request with the source "Model availability".

With authorized access to the same working installation, run `agy models`
privately to inspect listed IDs. PA selects only supported variants of the four
supported families. A separate query can differ.

### When PA cannot use the list

PA then stops with the source "Model inventory", names the cause it could prove
and says whom to ask. It uses no part of that list and does not query again by
itself. Repeat the request once the cause is fixed.

| What PA reports | What happened |
| --- | --- |
| No usable `agy` executable | PA could not find one it can use on the command search path. PA made no query. |
| The same executable could not be confirmed | After the query PA could not verify it again. It may have been replaced, changed or removed. |
| The query timed out | It took longer than 60 seconds. |
| The query failed | It could not run, ended with an error or was stopped by a signal. |
| The output limit was exceeded | The query wrote more than 32 KiB. |
| An unexpected diagnostic | The query wrote something other than its usual progress line to stderr. |
| An invalid list | At least one row is damaged or repeated, also when PA would ignore that model. |
| No entries | The query succeeded and listed nothing. |
| The cause is unknown | PA could not tell why the check failed. |

The source "Model settings" means that PA got no valid model and effort from the
command, mode, team or PA settings. One of them is unsupported, a setting is
invalid or unreadable, or `--effort` contradicts an exact variant. PA reports that
before any query.

## Preview a session

```sh
NO_COLOR=1 pa run agy --dry-run --model carbon --effort xhigh --result answer-only
pa run agy --dry-run --headless --objective 'Summarize local notes' --result answer-only
pa-agy --dry-run --ticket PAP-464 --ticket-worktree --result answer-only
```

The output shows the proposed session and checkout, requested and selected
model and effort, and result intent. If a family lacks the requested level, the
preview shows the highest listed lower level and says so. An exact variant must
be listed. Applied effort remains unverified. A ticket worktree needs an
explicit ticket. A preview can check model metadata and does not create a job,
primer, checkout change, or deployment record.

Result options and ticket worktrees are preview-only. An answer-only declaration
states the expected result, and a verified assignment can require two results
in controlled tests. With no declaration, a normal exit without failure would
be partial.

## Start a tracked session

Both entrypoints track live sessions by default in the current directory.
`--tracking-only` is an optional compatibility flag. Headless sessions need a
team or an objective.

```sh
pa run agy --team rogue-one --objective "testing"
pa-agy --team rogue-one --objective "testing"
pa-agy --headless --ticket PAP-464 --objective 'Summarize local notes'
pa status --running
pa status d-123abc
pa status --wait d-123abc
```

Use the deployment ID printed by the start command in place of `d-123abc`.
The headless command returns after PA records the native PID. Interactive
tracking keeps the native terminal attached. Plain `agy` sessions run outside PA.

With `--team`, PA loads the selected team's eligible instructions and
configured default mode. Use `--mode` with `--team` to select another eligible
mode. Some modes require a ticket. Pass `--ticket` or inherit a canonical
`PA_TICKET_ID` from the calling session. Use `--model` and `--effort` to override
the configured settings for this run.

PA hooks are unavailable. Native Antigravity permissions apply unless you
[skip them for one run](#skip-tool-permission-requests-for-one-run). Managed,
profile and capability workflows, delegation, PA tasks, native argument
passthrough, automatic token usage and verified results are unavailable.

PA saves context and the objective in a private `primer.md`. For a team run,
PA sends a kickoff prompt pointing Antigravity to that file. Without a team,
PA passes the prompt inline to Antigravity. For headless runs
the private `headless.log` contains raw native stdout and stderr, which can
include sensitive data. Read it locally using the path shown by PA. Deployment
status and activity record the selected model, lifecycle and output location.
They exclude the prompt and raw native output. Treat the deployment folder as
private.

A clean native exit records a partial outcome because results are unverified.
A process failure or signal records a crash when the launcher can confirm
settlement. The launcher owns the terminal record. `pa registry complete`
cannot publish a result for a tracking deployment.

If the start acknowledgement is lost or status stays running after the
launcher disappears, inspect the original deployment and its private files.
Ask the PA owner to reconcile the original run before starting another.
A missing PID or wait timeout cannot establish abandonment. Generic registry
cleanup leaves these unresolved records for the owner.

## Skip tool permission requests for one run

`--dangerously-skip-permissions` asks Antigravity to approve every tool
permission request in one tracked run, without prompting. It works with
`pa run agy` and `pa-agy`, interactive and headless, with or without a team.
No setting, environment variable or team file can turn it on. Any caller that
can start a run can pass it, including automation, so the option does not prove
that a person approved the run.

**Isolate first.** Every tool can then change or expose anything that Antigravity
can reach: files, credentials, PA data and the network. PA hooks are absent. PA
does not provide isolation and does not check it. Prepare a disposable machine
or virtual machine with a scoped account and restricted network access before
you start. Keep a way to stop it from outside.

```sh
pa run agy --dry-run --dangerously-skip-permissions --objective 'Edit the scratch file'
pa run agy --dangerously-skip-permissions --objective 'Edit the scratch file'
pa-agy --headless --dangerously-skip-permissions --objective 'Edit the scratch file'
```

For such a run PA also passes the native `--no-server` option. It asks
Antigravity to use its own helper process instead of a shared one. The helper is
not a sandbox. PA has no separate option for it.

For a preview or a launch with this option, PA runs `agy --help` once after it has
selected a model. It requires both native options in the exact form it has
verified. A different layout or description, an error, no answer within five
seconds, or a changed executable stops the request. PA never falls back to an
ordinary run. Compare `agy --help` with the installation owner, then repeat the
command.

This check reads what the binary declares. It cannot show that a build honors
the options. PA also stops when the help holds an extra note it can recognize.
It cannot recognize a note written and aligned exactly like one more command or
option, so read the help of a new build yourself. As of 2026-12-30 no
Antigravity build is qualified for this option. The verified help text comes
from version 1.6.3, which still needs trials on an isolated host. After any
Antigravity update, treat the new build as unqualified, even with the same help
text, until the runtime owner has repeated the trials. The runtime tool matrix,
kept outside this repository, holds the current evidence. PA does not enforce
it.

### What you see

PA prints one warning before it starts Antigravity and saves the same text in the
private `primer.md`. The rest matches an ordinary run: one deployment ID, a
private `headless.log` for headless work, and a partial outcome after a clean
exit. PA does not carry the option over to another run.

If PA has registered the run and can prove that Antigravity never started, it
records one crash and prints "agy session did not start" with the original ID.
Fix the reported cause before you start a new run. If PA cannot confirm the
start or the final record, or if someone else ended or changed the run before
Antigravity started, it says that the state is uncertain. For a background run
that has already started, PA adds this notice to the private `headless.log` and
to `pa status <id> --activity`. Both writes can fail. `pa status` can show
`running`, an end that PA saved without a confirmation, or an end that someone
else recorded. None of them proves what happened. Do not repeat the work until
the original run is reconciled.

Antigravity can resume a conversation outside PA with its own options. Nobody
has verified yet whether a conversation from such a run then asks for permission
again. Check that on the isolated host before you rely on it.

### Stop unsafe work

1. Contain the isolated environment first, including its storage and network.
2. Match the deployment ID in `pa status` with the recorded native PID and its
   start time. Do not signal a guessed or reused PID.
3. Interrupt that process and leave the PA launcher running, so that it can
   record the end.
4. End the remaining tools through the host. A tool can outlive Antigravity, and
   a PA record does not show that every tool has stopped.
5. Confirm from outside that no process and no further writes remain. If you
   cannot match the process, isolate the whole environment and ask its owner.

Write down the stop time, the deployment ID, the action and what remained,
separately from the PA record. That record depends on what you stopped:

- **The PA launcher, with SIGINT, SIGTERM or SIGHUP:** once Antigravity runs, PA
  passes the signal on. It records a crash when Antigravity ends, even if
  Antigravity then exits normally.
- **The PA launcher, by force:** nothing is passed on or recorded. The run stays
  `running` in `pa status`, and Antigravity can keep working without prompts.
- **Only Antigravity:** if it exits normally, PA cannot see the stop and records
  a partial outcome. Otherwise it records a crash.

Keep the private files and compare the real effects before you repeat anything.

## Read authorized saved usage

Point PA at one dedicated metadata export that you are authorized to read.
The flag takes precedence over the environment variable. Use the environment
setting for both the daily CLI and the offline facts dashboard.

```sh
pa usage daily --runtime agy --agy-usage-file /absolute/path/agy-usage.jsonl
PA_AGY_USAGE_FILE=/absolute/path/agy-usage.jsonl pa usage daily --runtime all
PA_AGY_USAGE_FILE=/absolute/path/agy-usage.jsonl pa facts scan --date 2026-12-24
```

This is a controlled PA interchange contract. A native exporter or collector
has not been qualified. There is no automatic discovery of private history.
Keep transcripts, prompts, credentials, and profile data out of the file.
No setup or hooks are required for the reader. Use a regular file with no
symlinks in its selected path. The reader takes up to 16 MiB per scan and
2 KiB per line.

Line one declares the schema. Each subsequent line has exactly these fields.

```jsonl
{"schema":"pa-agy-usage/v1"}
{"schema":"pa-agy-usage/v1","source":"tracked","conversation":"example","generation":"first","sequence":0,"timestamp":"2026-12-24T01:00:00.000Z","model":"gemini-4-carbon-high","kind":"baseline","total":0}
{"schema":"pa-agy-usage/v1","source":"tracked","conversation":"example","generation":"first","sequence":1,"timestamp":"2026-12-24T01:01:00.000Z","model":"gemini-4-carbon-high","kind":"cumulative","total":100}
{"schema":"pa-agy-usage/v1","source":"plain","conversation":"other","generation":"first","sequence":1,"timestamp":"2026-12-24T01:02:00.000Z","model":"gemini-4-carbon-high","kind":"call","total":40}
```

The exporter must preserve the same conversation, counter generation, sequence,
model, timestamp, kind, and total across copies. Use distinct conversation IDs
for distinct conversations. IDs are up to 96 ASCII letters, digits, dots,
underscores or hyphens, beginning with a letter or digit. Use canonical UTC
timestamps with milliseconds and nonnegative safe integers for counts. Label
records `tracked`, `plain`, or `display`. Display copies contribute no usage.
Both tracked and plain copies must use one identity namespace. If identity or
overlap cannot be established, represent the unknown record as incomplete
metadata rather than inventing an identity or publishing a speculative count.

Per-call totals count once. Cumulative series start with an observed zero
baseline at position zero and use contiguous sequence numbers. Start a fresh
generation for a verified baseline after a reset or model change. For an
unresolved interval, PA keeps established deltas on their event dates and marks
coverage incomplete. A later contiguous pair with a compatible model and
nondecreasing counter can establish a new delta. Conflicting copies mark
coverage incomplete, and a unique tracked record can retain the known value.
Usage attaches to the event day in the CLI's chosen timezone and in ICT for
the dashboard. Plain usage creates no deployment or task history.

Only token totals are available for Antigravity. Prices and component counts
are unavailable. Missing, unreadable, or rejected metadata can leave confirmed
totals incomplete. To recover, restore the authorized export and rerun the same
daily report or rescan that facts date. Replays with the same identity count once.
