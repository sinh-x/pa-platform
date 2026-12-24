# Antigravity previews and saved usage

PA supports explicit Antigravity previews with `pa run agy`. The Nix package
also includes `pa-agy` for the same guarded command. To preview a model, the
operator supplies the native `agy` binary on PATH. PA checks the model listing
from that binary. `pa run agy --help` works without it. If the inventory check
blocks, ask the installation owner to verify the binary and complete model
listing before repeating the preview.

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
partial. Interactive and background starts are blocked while live protection
is unverified. This also blocks live Builder delegation and handback on agy.
Keep the assignment and any retained state with the Manager and safety owner.
A successful preview does not authorize a launch. Managed deploy does not offer
agy. Direct native sessions use the operator's own settings.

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
