# Daily activity: sources and reading rules

The daily activity review (PAP-453) shows what happened in a project on one local day. This page records where each fact comes from, how it is read, and what is still missing.

The foundation and the day view are in `packages/pa-core/src/daily-activity/`. A dashboard page can draw the view, but no normal launch has it yet: the page exists only when the caller of `startSessionDashboard` supplies an activity reader, and the PA command does not. Only tests and the browser fixture supply one, with invented data. Daily Facts v1 (`pa facts`) is separate and unchanged.

| Module | Purpose |
|---|---|
| `registry-read.ts` | Reads one day from the registry without changing it |
| `local-day.ts` | Turns a date and time zone into UTC bounds |
| `session-end.ts` | Tells real process exits from later record settlement |
| `admission.ts` | Decides which repositories, records and fields may be shown |
| `budget.ts` | Holds the shared limits for one observation |
| `model.ts` | Defines events, coverage, counts, stable keys and ordering |
| `day-view.ts` | Turns admitted records into totals, attention items and ticket rows |
| `day-scale.ts` | Places instants and hour ticks on the true length of the day |

## Times

Each time has one meaning, and none replaces another.

| Field | Meaning |
|---|---|
| `occurredAt` | When the event happened. Days are chosen by this field. Null when the source did not record it |
| `observedAt` | The earliest durable record that PA had seen the event. Null when there is no such record |
| `readAt` | When the source was read |
| `cutoffAt` | The end of the evidence. Later facts are outside the observation |

A day runs from its first local instant up to the first instant of the next date. For today it stops at the cutoff. Clock changes make some days 23 or 25 hours long, so nothing assumes 24. The zone must be a named zone, such as `Asia/Ho_Chi_Minh`. A missing zone is an error. The reader never uses the host's zone instead.

Repeated reads of one event collapse by source and native ID. Events at the same instant stay separate, in source order, then by source name and ID.

A count of zero needs complete evidence. With a gap, a count is either a partial number or null with a reason.

## The day view

`buildDayView` is a pure function. It takes admitted records, coverage, a resolved day and filters. It reads no source and no clock, so the dashboard, and later the command and the API, all count in the same way. Its input types are the contract for the collectors.

**What belongs to a day.** A run belongs once when it started in the day, really ended in it, or was active in it while still open. Spanning the day is not enough. A record that PA closed later does not place a run in the day. Such earlier runs are counted in `omitted.endUnknown`. A run that is present only because files changed is marked possible.

**Later evidence.** An end after the day is shown separately. During the day the run counts as open, and its age stops at the end of the day.

**Filters.** Project and ticket must match the same ticket link. The project comes from the ticket, so work without a ticket is found by repository or under No ticket (`ticket=none`). Team, runtime and outcome select runs, and keep only the commits and events that are tied to a matching run.

| Commit count under a run filter | When |
|---|---|
| Inapplicable, no number | Commits exist, but none is tied to a matching run and some do not say which run made them |
| Partial number | Some commits match, and others do not say which run made them |
| Zero | Every commit says which run made it, none matches, and Git was read completely |

**Counting.** Copies of one commit merge by repository and full ID. A recorded ticket link outweighs an inferred one. A run or commit under two tickets appears in both rows and counts once in the totals. `totals.inSeveralRows` says how many do this.

**Needs attention.** Each run appears once, under its first matching reason:

1. Failed or crashed
2. Partial, dead or unknown outcome
3. Running, with only possible activity
4. Running for more than four hours. This is an age reminder, not a fault

**Scale.** Every mark, bar end and hour tick is a share of the real time between two local midnights. On a day when the clocks change, a skipped hour has no tick and a repeated hour has two, with different UTC offsets.

## The dashboard page

With a reader, the dashboard also serves `/activity`, its script and style, and `GET /v2/activity`. Without one, every response is the same as before and these paths give 404.

The data route uses the same host, origin, cookie and header guards as the other routes. `timezone` is required. `date` is optional and defaults to today in that zone. The other selectors are `project`, `repo`, `ticket`, `team`, `runtime` and `outcome`.

| Reply | Cause |
|---|---|
| 400 `timezone`, `date` or `filters` | A selector is missing, unknown, repeated, malformed or in the future. The reader is not called |
| 503 `busy` | Another activity read is running |
| 503 `response-limit` | The view is too large |
| 503 `capture-unavailable` | The reader failed. The reply never contains its message |

The page shows the date and cutoff, coverage, filters, totals, Needs attention and the ticket rows, in that order. A filter, date or zone change reads again, and a late reply for an earlier choice is dropped. Sorting, the Needs attention list filter and opening rows happen in the browser and never change the totals.

The time zone starts as Automatic, which uses the browser's own zone. A chosen zone is saved for that dashboard address, so another port starts as Automatic again.

### Try it with invented data

Build both packages first. The script uses temporary folders only, and never opens your registry.

```bash
# Browser checks. The last argument is an optional folder for screenshots.
node scripts/dev/daily-activity-browser-fixture.mjs <playwright module> <chromium> <folder>
# A disposable registry of about 110 MB and a Git repository, read cold and warm.
node scripts/dev/daily-activity-browser-fixture.mjs --rehearse
```

## Source mapping

"Reader" says whether the source can be read now. The planned readers follow in a later phase. Their rows record what the existing data allows.

| Source | Reader | Native identity | Event time | Observation time | Known gaps |
|---|---|---|---|---|---|
| Registry runs and events | `readRegistryDay` | Event row `id`, `deployment_id` | `timestamp` on the event | None recorded | See [Run ends](#run-ends). A stronger terminal record can replace an earlier one, which removes the earlier row |
| Ticket switches | Registry `ticket-associated` events | Event row `id` | `timestamp` | None recorded | Holds the previous and new ticket, not complete time intervals |
| Ticket changes | Planned, from the ticket audit log | None. The log has no entry ID, so a reader must derive one from the position and content | `timestamp` on the entry | None recorded | Entries written together can share a time. Keep file order |
| Tasks | Planned, from the deployment task snapshot | `deploymentId` and task `id` | `startedAt`, `endedAt`, `createdAt`, each optional | None. `updatedAt` dates the snapshot, not a task event | Holds the latest state only. Earlier transitions are lost |
| Activity log | Planned, from the deployment activity log | None. Derive from position and content | `timestamp` on the line | None recorded | A run may have no log. The existing `readActivityEvents` helper replaces a missing time with the current time, so it must not be used here |
| File times | Planned, metadata only | None | Modification time, shown as possible activity | None recorded | A later write erases earlier evidence. Proves neither progress nor a live process |
| Git commits | Planned, from registered repositories | Full 40-character commit ID per repository | Committer time | None recorded | Ticket attribution needs an exact link, or a proven branch or worktree binding |
| Linked commits | Planned, from the ticket record | Repository and commit ID | `linkedAt` dates the link, not the commit | None recorded | Commit metadata may have been supplied by hand |
| Delivery records | Planned, from records PA already holds | Depends on the record | Depends on the record | Depends on the record | There is no shared record of hosted pull requests or releases. Show those as unknown |

`observedAt` is null for every registry event, because the registry stores one time for each event.

## Permitted fields

`admitFields` copies only these fields. Everything else stays inside the reader, including paths, primers, notes and log locations.

| Record | Fields |
|---|---|
| Run | ID, team, mode, runtime, provider, status, start time, ticket, objective |
| Registry event | Event, time, status, exit code, summary, error, ticket, previous ticket, actor, reason |
| Ticket | ID, status, priority, type, title, summary, created, updated and resolved times |
| Ticket change | Ticket, action, actor, time |
| Commit | Commit ID, time, message |

- Prose is checked as a whole and then shortened. Text that fails the check becomes `withheld`, with none of the original.
- Run text uses the stricter objective check, which withholds any text that contains a slash.
- A ticket ID is shown only when it belongs to the same project as the record.
- Links to parent, resumed or review runs are not on the list. The other run needs its own admission first.
- Gaps are fixed reason codes. They never hold a path, a project name or an ID.

## Which repositories count

Eligibility comes from the current registration, and is worked out again for every observation and replay. A saved result does not make a repository eligible.

- The registered path must be the real root of a primary Git repository.
- A linked worktree counts as its primary repository when the Git records on both sides agree.
- Another registered name counts as an alias when it leads to an eligible repository now and does not have a different ticket prefix. A redirected alias is dropped, and so are the records that depend on it.
- A run is eligible when its recorded root is registered and its recorded worktree belongs to that root. A worktree that no longer exists cannot disagree, because PA returns worktrees after use.
- A ticket is eligible when its project, its ID prefix and the registration agree.

## Run ends

The registry has no typed origin for terminal events. `classifySessionEnd` recognises the exact text its writers use, and only with the status, exit code and fallback flag that the same writer sets.

| Result | Written by | Effect |
|---|---|---|
| Exit | A launcher that saw its process end. This includes signals, errors and a clean exit without a completion note | Can place the run in a day |
| Administrative | `registry sweep`, `registry clean`, stale process detection in `status --wait`, Pi supervisor recovery, Codex recovery | Shown as a later observation. Never an end time, a duration or progress |
| Unknown | Anything else, such as an older record without an exit code | End time unknown, with a gap |

The fallback flag alone proves nothing. Launchers and the sweep both set it.

## Limits

One budget covers a whole observation, including retries: 12 seconds of collection, 512 MiB of input and 250,000 records. An idle registry may be at most 256 MiB. Later readers also have 20,000 metadata entries for each run, and a page must stay under 2 MiB within the host's 15 seconds. Reaching a limit gives a gap, not a shortened list that looks complete.

## Reading the registry safely

The reader returns a coherent committed snapshot, or a gap with no rows.

**Idle registry (no log file).** The database file is copied into memory and queried there. SQLite never opens the file, because even a read-only open would create the missing log and index.

**Live registry (log and index present).** The reader uses a read-only SQLite connection, so its locks stay coherent with the writers.

There is one race to close. SQLite opens the log and index with permission to create them. The last writer deletes both when it closes, and that can happen just after the reader has checked for them. The reader therefore takes a shared lock on the database before it makes that check:

1. A read-only connection in exclusive locking mode tries to read. It must get an exclusive lock before it may open the log, and a read-only file cannot have one. The read fails before it touches the log or index, but the connection keeps its shared lock.
2. While that lock is held, writers can still commit, but none can delete the log or index.
3. The reader checks the files again, and then opens the connection that it queries.

After every read the reader compares the identity of the database, log and index with the first check. For an idle registry it also compares size and times. Any difference is a gap.

| Situation | Result |
|---|---|
| Log without its index | `registry-index-missing`, and nothing is created |
| File replaced, or a writer started or finished during the read | `registry-unstable` |
| Symbolic or hard link | `registry-unsafe` |
| A closing writer refused the lock | `registry-busy` |

A gap can be temporary. A caller may try again with the same budget.

### Measured result

Measured on Linux with Node 22.23 and SQLite 3.53.4, on disposable registries:

| Case | Size | Result |
|---|---|---|
| Idle | 105 MB | Complete in about 0.24 s. One read-only open. No write, truncate, rename or delete. No new files |
| Live, latest commit only in the log | 105 MB | Complete in about 0.02 s, including that commit. The database and log were unchanged. The only writable mapping was the existing index |
| Another process committing about every millisecond, with frequent checkpoints | Over 70 MB | 15 of 15 reads complete. Each run appeared together with its event |
| Last writer closes before the lock | Small | Gap. No files created |
| Last writer closes after the lock | Small | Complete. The log and index stayed in place |

### Rules for callers

- Keep the read synchronous. Other code in the process must not open or close the registry during it.
- Do not read `registry.db` with ordinary file calls in a process that has it open through SQLite. Closing any descriptor for the file drops that process's SQLite locks.
- When the process already has the registry open, the reader confirms its lock in `/proc/self/fdinfo`. Without `/proc` it reports `registry-busy`.
- If the last writer closes during a read, the log and index stay on disk until the next writer closes, as with any SQLite reader.

## Contracts that do not exist yet

Three contracts are still missing. Each belongs to another ticket, and none has been implemented. Until then the view must show the limits below and must not guess.

| Ticket | What it must provide | What the view shows without it |
|---|---|---|
| PAP-450 | Typed relationships between tickets, and which ones a viewer may follow | No related-ticket links. Work is never credited to another ticket |
| PAP-451 | Ordered ticket intervals for a run; recorded parent, review and resume links; role history that is safe to show | The launch ticket and the current ticket separately, with history unavailable. Review attempts are not grouped |
| PAP-452 | Process health with a time, its origin and the meaning of a timeout | Health unknown, next to the recorded status. A crash is never inferred |
