# Antigravity tracking, previews and saved usage

PA supports explicit Antigravity previews with `pa run agy`. The Nix package
also includes `pa-agy` for the same guarded command. To preview a model, the
operator supplies the native `agy` binary on PATH. PA checks the model listing
from that binary. `pa run agy --help` works without it. If the inventory check
blocks, ask the installation owner to verify the binary and complete model
listing before repeating the request. Install and configure native Antigravity
through your usual setup. PA uses the existing native account and settings.

```sh
NO_COLOR=1 pa run agy --dry-run --model carbon --effort xhigh --result answer-only
pa run agy --dry-run --headless --objective 'Summarize local notes' --result answer-only
pa-agy --dry-run --ticket PAP-464 --ticket-worktree --result answer-only
```

The output shows the proposed session and checkout, requested and selected
model and effort, and result intent. A family can select the highest available
lower effort. An exact listed variant must match. Applied effort remains
unverified. A ticket worktree needs an explicit ticket. A preview can check
model metadata and does not create a job, primer, checkout change, or deployment
record.

An answer-only declaration states the expected result. A verified assignment
can require two results in controlled tests. Live declaration references are
unavailable. With no declaration, a normal exit without failure would be
partial. Protected starts remain blocked while live protection is unverified.
Managed deploy and Builder delegation are unavailable on agy.

## Start a tracking-only session

Use the explicit opt-in on each direct request. Both entrypoints use the current
directory. Headless tracking needs an objective. Supply an optional ticket
explicitly or inherit a canonical `PA_TICKET_ID` from the calling session.

```sh
pa run agy --tracking-only --model neon
pa-agy --tracking-only --headless --ticket PAP-464 --objective 'Summarize local notes'
pa status --running
pa status d-123abc
pa status --wait d-123abc
```

Use the deployment ID printed by the start command in place of `d-123abc`.
The headless command returns after PA records the native PID. Interactive
tracking keeps the native terminal attached. Starts without the opt-in remain
blocked. Team, mode, result declarations, ticket worktrees and native argument
passthrough are unavailable on the tracking route. Plain `agy` sessions run
outside PA.

PA hooks are absent and native permissions apply. Native-hook trials observed
protected synthetic reads proceeding after checker timeout, crash or invalid
reply, and prompt delivery proceeding after a checker crash. Tracking provides
none of the PA checks C1–C6. Managed workflows, delegation, tasks, automatic
token usage and verified results are unavailable.

PA saves the private `primer.md` with context and objective. For headless runs
the private `headless.log` contains raw native stdout and stderr, which can
include sensitive data. Read it locally using the path shown by PA. Deployment
status and activity record the selected model, lifecycle and output location.
They exclude the prompt and raw native output. Treat the deployment folder as
private. The native executable also receives the primer as an argument.

A clean native exit records a partial outcome because results are unverified.
A process failure or signal records a crash when the launcher can confirm
settlement. The launcher owns the terminal record. `pa registry complete`
cannot publish a result for a tracking deployment.

If the start acknowledgement is lost or status stays running after the
launcher disappears, inspect the original deployment and its private files.
Ask the PA owner to reconcile the original run before starting another.
A missing PID or wait timeout cannot establish abandonment. Generic registry
cleanup leaves these unresolved records for the owner.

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
