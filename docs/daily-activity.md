# Daily activity: sources and reading rules

The daily activity review (PAP-453) shows what happened in a project on one local day. This page records where each fact comes from, how it is read, and what is still missing.

The foundation and the day view are in `packages/pa-core/src/daily-activity/`. A dashboard page can draw the view, but no normal launch has it yet: the page exists only when the caller of `startSessionDashboard` supplies an activity reader, and the PA command does not. Only tests and the browser fixture supply one, with invented data. `collectActivity` reads PA's own records and the local Git history for a day. Daily Facts v1 (`pa facts`) is separate and unchanged.

| Module | Purpose |
|---|---|
| `registry-read.ts` | Reads one day from the registry without changing it |
| `local-day.ts` | Turns a date and time zone into UTC bounds |
| `session-end.ts` | Tells real process exits from later record settlement |
| `admission.ts` | Decides which repositories, records and fields may be shown |
| `budget.ts` | Holds the shared limits for one observation |
| `model.ts` | Defines events, coverage, counts, stable keys and ordering |
| `collect.ts` | Runs every reader for one day under one budget, and reports what each source covered |
| `session-records.ts` | Turns registry rows into runs, and looks for their activity |
| `progress-read.ts` | Finds the last request and progress in a run's activity log and task list |
| `file-times.ts` | Finds the newest file change of a run, from metadata only |
| `ticket-records.ts` | Reads ticket changes from the audit log, and the tickets they belong to |
| `delivery-records.ts` | Reads document approvals |
| `git-read.ts` | Runs Git safely, and reads the local history of one repository and Git's own logs of its branches |
| `commit-records.ts` | Picks the commits and tags of the day, and decides which ticket a commit belongs to |
| `line-reader.ts` | Opens single source files safely, and streams JSON lines |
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

A count of zero needs complete evidence. With a gap, a count is either a partial number or null with a reason. Commit counts for a ticket row or a ticket or project filter depend on both ticket and Git coverage. A missing ticket can leave the repository count intact while the count for a particular ticket is unknown.

## The day view

`buildDayView` is a pure function. It takes admitted records, coverage, a resolved day and filters. It reads no source and no clock, so the dashboard, and later the command and the API, all count in the same way. Its input types are the contract for `collectActivity`.

**What belongs to a day.** A run belongs once when it started in the day, really ended in it, or was active in it while still open. Spanning the day is not enough. A record that PA closed later does not place a run in the day. Such earlier runs are counted in `omitted.endUnknown`. A run that is present only because files changed is marked possible.

**Later evidence.** An end after the day is shown separately. A real exit proves that the run was open during the day, so it counts as running and its age stops at the end of the day. A record that PA closed later, or one of unknown origin, proves neither. That run has an unknown outcome and end, and no age.

**Filters.** Project and ticket must match the same ticket link. The project comes from the ticket, so work without a ticket is found by repository or under No ticket (`ticket=none`). Team, runtime and outcome select runs, and keep only the commits and events that are tied to a matching run.

| Commit count under a run filter | When |
|---|---|
| Inapplicable, no number | Commits exist, but none is tied to a matching run and some do not say which run made them |
| Partial number | Some commits match, and others do not say which run made them |
| Zero | Every commit says which run made it, none matches, and Git was read completely |

**Counting.** Copies of one commit merge by repository and full ID. A recorded ticket link outweighs an inferred one. A run or commit under two tickets appears in both rows and counts once in the totals. `totals.inSeveralRows` says how many do this.

**Needs attention.** Each run appears once, under its first matching reason:

1. Failed or crashed
2. Partial, dead or unknown outcome. This includes a run whose record PA closed after the day, because how and when it ended is not known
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

The time zone starts as Automatic, which uses the browser's own zone. A chosen zone is saved for that dashboard address, so another port starts as Automatic again. If the browser cannot supply a zone, resetting to Automatic hides the previous day and ignores any pending reply until you choose a zone.

### Try it with invented data

Build both packages first. The script uses temporary folders only, and never opens your registry.

```bash
# Browser checks. The last argument is an optional folder for screenshots.
node scripts/dev/daily-activity-browser-fixture.mjs <playwright module> <chromium> <folder>
# Disposable PA records and Git repositories, read cold and warm.
node scripts/dev/daily-activity-browser-fixture.mjs --rehearse
```

The rehearsal builds a registry of about 110 MB, 3,500 ticket files of 34 MB, a ticket audit log of 44 MB with 62,000 lines, activity logs, a task list, nested files and a small Git repository. It reads them with `collectActivity`, checks every count and confirms that no file changed. Then it adds eight repositories with 40,000 commits and 16 worktrees, and reads again.

| One local run, Node 22.23 and Git 2.55 | Collector, cold | Collector, warm | Input | Records |
|---|---|---|---|---|
| PA records and one small repository | 1.1 s | 1.0 s | 195 MB | 77,000 |
| With eight more repositories | 1.8 s | 1.8 s | 199 MB | 117,000 |

The system may already have cached the files for a cold read. A final check adds 80 earlier runs with 1,000 activity lines each. It requires 85 known sessions in total and recorded progress for every added run.

## Source mapping

"Reader" names the function that reads the source.

| Source | Reader | Native identity | Event time | Known gaps |
|---|---|---|---|---|
| Registry runs and events | `readRegistryDay` | Event row `id`, `deployment_id` | `timestamp` on the event | See [Run ends](#run-ends). A stronger terminal record can replace an earlier one, which removes the earlier row |
| Ticket switches | Read with the registry (`ticket-associated`), but not shown as events. | Event row `id` | `timestamp` | Holds the previous and new ticket, not complete time intervals. A run shows its launch and current ticket |
| Ticket changes | `readTickets`, from the ticket audit log | Byte position of the line, then the first 16 characters of its SHA-256 | `timestamp` on the entry. File order breaks ties | The log is the only history. A rewritten log gives new identities |
| Ticket records | `readTickets`, only for tickets that the day needs | Ticket ID | None. Title and status are as they were at the read | An earlier title or status is not reconstructed |
| Tasks | `readProgress`, from the deployment task list | None. A run keeps only its latest task time | `startedAt` and `endedAt`. `updatedAt` dates the file, so it is not used | Holds the latest state only. Earlier transitions are lost |
| Activity log | `readProgress`, from the deployment activity log | None. A run keeps only its last request and last progress | `timestamp` or `ts` on the line. A line without one is a gap | A run may have no log. The `readActivityEvents` helper replaces a missing time with the current time, so it must not be used here |
| File times | `latestFileTime`, metadata only | None | Modification time, shown as possible activity | A later write erases earlier evidence. Proves neither progress nor a live process |
| Git commits | `readCommitDay` | Full 40-character commit ID per repository | Committer time | See [Commits](#commits). The run that made a commit is unknown |
| Annotated local tags | `readCommitDay` | Repository and the full ID of the tag | Tagger time | Shows no publication. A lightweight tag has no time, so it is left out |
| Ticket links to branches and commits | `readTickets`, from every admitted ticket | Ticket, repository, and branch or commit | `linkedAt` | Holds the current links only. A removed link leaves no interval |
| Document approvals | `readApprovals`, from PA's approval files | Ticket and decision ID | `recordedAt` | See [Delivery records](#delivery-records) |

`observedAt` is null for every event read so far, because each of these sources stores one time.

### Progress, requests and file times

Only a real exit ends the work of a run. PA can close the record of a run that goes on, so requests and progress after such a closing still count, on that day and later. The newest 16,000 such closings are checked, and more than that gives `source-over-limit`. A file time after the closing does not count.

A request is a user's message to a run. It keeps an open run in the day and is shown as **Last request**, but it is never progress. Before accepting activity or task evidence, the reader checks that the deployment folder is a real directory at its expected location and that its identity is unchanged across the read.

| Evidence | Read from |
|---|---|
| Request | A user prompt in the activity log |
| Progress | A tool call or result, thinking, a finished turn or the agent's own message in the activity log, or the start or end of a task |
| Neither | Everything else, such as session starts and ends and launcher notes |

File times are a fallback. They are read only for a run that started before the day, could still have been open, and has no request or progress in it. The walk stays inside the folder of that run. It skips symbolic links, files with a second name, other devices, and the files that PA writes itself: `activity.jsonl`, `deployment-tasks.json*` and `pi-redaction-audit.jsonl`. No file is opened and no name is kept.

Finding no file change proves nothing about a past day, or when a file was written again later. Both give `file-history-unknown`.

### Ticket changes

- One change can write several entries. Neighbouring entries with the same ticket and actor, at most one second apart, are one write. A general `updated` entry leaves out the fields that a specific entry already describes. A status or tag edit with other values stays a change of its own.
- Entries that change nothing are left out.
- A moved ticket keeps an alias file. Up to four moves are followed, and earlier events and runs appear under the new ID. When the new project is not registered, neither ID is shown.
- Events use fixed wording and known values. Comment text, descriptions and paths never leave the reader.

### Commits

**What counts.** A commit belongs to the day of its committer time. The author time is not used. A commit counts when a local branch or the head of a proven worktree reaches it. Backup branches and detached worktree heads are included.

- One full commit ID counts once per repository, however many checkouts or branches show it.
- If the budget runs out while checking branch history for attribution, the reader keeps commits already placed in the day and their exact links. It reports the gap and leaves unproven associations unassigned.
- A commit, its rebased copy and its squash are three commits. The view does not say that they are the same change, and three commits are not three deliveries.
- History that only a remote-tracking branch, a tag or a stash reaches is not counted. Such a commit counts only when a ticket links its full ID.

**Linked.** A recorded link confirms a ticket when its full ID is a commit in that repository. No branch needs to reach it, and it keeps its own date. A shortened ID confirms nothing. The ticket may belong to another registered project than the repository.

**Inferred.** Without a link, a commit gets a ticket only when all of this holds:

1. A ticket has a materialized link to a local branch that is still there, with a base, a head and a link time.
2. The recorded base and head are on the first-parent path of that branch.
3. The commit is on the same path, after the base, and was made at or after the link time.
4. No other admitted ticket claims it. This compares all tickets, whatever the filter shows.
5. No other branch without a proven link has it on its own first-parent path. This includes remote-tracking branches, because a rebase or fast-forward can bring in other people's commits. The branch's own pushed copy does not count against it.
6. The branch's own Git log shows that the commit was made on it, by a commit, amend, cherry-pick, revert, applied patch or merge. This keeps out work that a fast-forward, reset or rebase brought in from a branch that may be gone.
7. All tickets, the ticket audit log and the history of that repository were read completely.

An unassigned commit that seemed to match says why:

| Reason | Meaning |
|---|---|
| `conflict` | More than one ticket claims it |
| `shared-branch` | Another branch that is not linked to the ticket has it too |
| `imported` | A linked branch contains it, but it was not made on that branch. It comes from before the base, or through a merge, rebase or fast-forward |
| `before-link` | It was made before the ticket was linked to an existing branch |
| `link-incomplete` | The link is planned, or its base, head or time is missing or no longer fits |
| `evidence-incomplete` | A ticket, the ticket audit log or the history could not be read completely, another ticket's old branch cannot be traced, or the branch's own Git log is missing or has a gap |
| `link-not-exact` | A ticket links a shortened ID that fits it. From another ticket, this also stops an inference |
| `message-only` | Its message names a ticket, and nothing else does |

**Limits**

- The rules prefer no ticket to a wrong one. After a fast-forward merge, or with a backup of the same commit on an unlinked branch, an inferred ticket is lost. Linking the commit restores it.
- Git keeps the log of a branch only in the local repository, deletes it with the branch, and removes entries after 30 to 90 days by default. An older day, a clone made later, a deleted branch or a branch that was rebased can therefore lose inferred tickets. Linking the commit restores them.
- The branch that a commit was made on decides its ticket, whichever run made it. When a run of one ticket commits on the branch of another, the commit goes to the ticket of the branch. Sinh chose this rule on 23 December 2026.
- When another ticket's branch has changed or gone, its recorded head is used while Git still has that object. Without that object no ticket is inferred in the whole repository, because the lost branch could have held any commit. Removing that branch link, or linking the commits, restores the tickets.
- A ticket keeps the planning time of a link when the branch is made. The ticket audit log shows when that happened, and the link counts from then. Without a whole audit log no ticket is inferred.
- A run's worktree alone never gives a ticket, because PA does not record dated ticket intervals yet (PAP-451).
- A link to a commit that is not here gives `linked-commit-missing`, but only on days between its recorded author time and its link time.

**How Git is run.** Git starts without a shell, with fixed arguments, and receives full IDs on its standard input. A branch name is never an argument. User and system settings, inherited `GIT_*` variables, hooks, the file system monitor, replaced objects, grafts, network protocols and lazy fetching are all off. Only commands that write nothing are used. Each call ends at the remaining time or output limit. Git's own logs are read as files, at most 4 MiB each. Only the IDs, the time and the kind of change are kept, not the person or the message. Branches, tags and worktree heads are read again at the end, and a difference gives `source-changed`.

A partial clone is complete as long as every commit is there, because files are never read.

### Delivery records

Only typed records with a time are read. Prose is never searched for links or claims.

| Record | Used | Why |
|---|---|---|
| Approval files for document packages | Yes | Typed, with a decision ID and `recordedAt`. No person is named, because the record says its principal is not a proven identity. No caller of their writer was found outside its own module and tests, so a real store may hold none |
| Document and commit links in the ticket audit log | Yes, as ticket events | Typed and dated. A commit link is only a report that a commit exists, and the event says so. It shows the ID only while the linked repository is registered |
| Approval rows inside the registry | No | An approval whose file was never written is missed |
| Handoff approval files | No | A later revocation is stored only in the registry, so the file alone could mislead |
| Worktree return queue | No | It holds no times |
| Annotated local tags | Yes, from Git | Dated. The record says that no publication is recorded |
| Hosted pull requests, merges, releases and deployments | None found | PA keeps no typed, dated record of them |

Delivery is therefore never complete. It always reports `hosted-facts-unavailable`, and the ticket total reads "at least".

## Permitted fields

`admitFields` copies only these fields. Everything else stays inside the reader, including paths, primers, notes and log locations.

| Record | Fields |
|---|---|
| Run | ID, team, mode, runtime, provider, status, start time, ticket, objective |
| Registry event | Event, time, status, exit code, summary, error, ticket, previous ticket, actor, reason |
| Ticket | ID, status, priority, type, title, summary, created, updated and resolved times |
| Ticket change | Ticket, action, time, and the actor: a person, or a team and its role |
| Commit | Commit ID, time, message |
| Local tag | Name, when it is a plain label |

- Prose is checked as a whole and then shortened. Text that fails the check becomes `withheld`, with none of the original.
- Run text uses the stricter objective check, which withholds any text that contains a slash.
- A ticket ID is shown only when it belongs to the same project as the record. Otherwise the run says that its ticket is withheld, which is not the same as having none.
- Links to parent, resumed or review runs are not on the list. The other run needs its own admission first.
- Gaps are fixed reason codes. They never hold a path, a project name or an ID.

## Which repositories count

Eligibility comes from the current registration, and is worked out again for every observation and replay. A saved result does not make a repository eligible.

- The registered path must be the real root of a primary Git repository.
- A linked worktree counts as its primary repository when the Git records on both sides agree.
- Another registered name counts as an alias when it leads to an eligible repository now and does not have a different ticket prefix. A redirected alias is dropped, and so are the records that depend on it.
- A run is eligible when its recorded root is registered and its recorded worktree belongs to that root. It may have started in a subfolder of either, unless another repository lies between. A worktree that no longer exists cannot disagree, because PA returns worktrees after use.
- A run that started or really ended on the day in a root that is gone could belong to any project. It gives `run-project-unknown`, and nothing else about it is shown. A root that exists but is not registered stays silent.
- A ticket is eligible when its project, its ID prefix and the registration agree.

## Run ends

The registry has no typed origin for terminal events. `classifySessionEnd` recognises the exact text its writers use, and only with the status, exit code and fallback flag that the same writer sets.

| Result | Written by | Effect |
|---|---|---|
| Exit | A launcher that saw its process end. This includes signals, errors and a clean exit without a completion note | Can place the run in a day |
| Administrative | `registry sweep`, `registry clean`, stale process detection in `status --wait`, Pi supervisor recovery, Codex recovery | Shown as a later observation. Never an end time, a duration or progress |
| Unknown | Anything else, such as an older record without an exit code | End time unknown, with a gap |

A time without an offset is not used, because its meaning depends on the machine that reads it. It gives `event-time-missing`.

The fallback flag alone proves nothing. Launchers and the sweep both set it.

## Limits

One budget covers a whole observation, including retries: 12 seconds of collection, 512 MiB of input and 250,000 records. An idle registry may be at most 256 MiB. A page must stay under 2 MiB within the host's 15 seconds. Reaching a limit gives a gap, not a shortened list that looks complete.

Each reader has a share, so a large source cannot use up the time of the others. What a reader uses also counts in the whole budget. File times are read after all logs, and their time starts only then. Admission reads the worktree lists first, and one repository may use at most 200 ms and 1,000 records there. Over that limit its worktrees are left out, and the registry, approvals, tickets and Git report the gap. Git is read last, one repository after another, and one repository may use at most half of the time and output that is left, except the last one. Records are not divided: a repository that needs nearly all 55,000 leaves too few for the next ones, which then report `budget-records`. Dividing them would make one large repository fail every time. Every entry of a listed folder counts as a record, and output that Git printed before a limit counts as input.

| Reader | Time | Input | Records | Limit for one item |
|---|---|---|---|---|
| Admission | 0.5 s | 4 MiB | 5,000 | See above |
| Registry | 3 s | 264 MiB | 25,000 | |
| Activity logs and tasks | 2.5 s | 96 MiB | 70,000 plus unused admission and registry records | 16 MiB for each log |
| File times | 1 s | Metadata only | | 20,000 entries for each run |
| Approvals | 0.5 s | 8 MiB | 5,000 | 256 KiB for each file |
| Tickets | 2.5 s | 112 MiB | 90,000 | 96 MiB for the audit log, 1 MiB for each ticket |
| Git | 2 s | 28 MiB of output | 55,000 lines of output | |

Admission and registry reads finish before the logs. Together these three readers can visit at most 100,000 records, leaving the other readers their full shares. Runs are read newest first, so a limit first leaves out old runs without a recorded end.

If a log grows during a read, the reader checks the original bytes again under the same time and input limits. A changed prefix gives `source-changed`. If the check exceeds a limit, coverage is incomplete. Appended lines wait until the next read.

## Gaps in single files and repositories

| Reason | Meaning |
|---|---|
| `source-missing` | An expected file or folder is not there. A missing task list is normal and is not a gap |
| `source-unsafe` | A link, a file with a second name, or not an ordinary file. It is not opened |
| `source-unreadable` | The read failed |
| `source-over-limit` | One file, line or folder is over its own limit |
| `source-changed` | The file was replaced, cut or rewritten during the read. Lines added at the end are normal and are left out |
| `records-malformed` | A line or record is damaged or belongs elsewhere. The other records still count |
| `file-history-unknown` | No file change was found, but later writes may have hidden one |
| `history-incomplete` | The Git history is shallow or damaged, or a commit is missing. The commits that were read still count |
| `linked-commit-missing` | A ticket links a commit that is not in the local repository |
| `run-project-unknown` | A run that started or ended on the day has a folder that is gone |
| `screening-unavailable` | The privacy patterns could not be loaded, so nothing was read |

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
