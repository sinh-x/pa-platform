# Local PPA session dashboard

## Use the dashboard

These instructions run the dashboard manually. For opt-in startup at boot on
NixOS, see the [system service guide](nixos-session-dashboard.md).

```sh
ppa sessions dashboard --help
ppa sessions dashboard --port 8787
```

Open the printed `http://127.0.0.1:8787/` address manually on the same host. Keep
this foreground command running. The project landing page reads each source once; use **Refresh observations**
for a new reading. The classic inventory is available at `/sessions-legacy` and
uses **Refresh capture**. Ctrl-C closes only this listener, not any listed
session. The page requires JavaScript; `ppa sessions` remains the plain-text/JSON
alternative. No browser installation, external assets or new dependency is required.

## Classic session inventory

Deployment, ticket and repository-key filters are exact AND intersections. Filter
edits apply only when Refresh is selected; the applied filters remain displayed
with the last successful capture. **Include nonverified candidate diagnostics**
matches `ppa sessions --all`. **Capture & exact filters** holds these controls,
the applied filter values, capture timestamps and full coverage reasons.

The selected ticket-first view uses responsive repository columns with one compact
card per exact ticket association inside each repository. Multiple deployments on
the same ticket share a card, not a location or process identity. Unknown/withheld
repositories and no-ticket/withheld-ticket buckets stay explicit. A shared ticket
ID in different repositories remains separate. The toolbar shows capture age and
coverage; each card retains the counts of mapped, qualified, unknown, ambiguous
and unmatched evidence represented by its sessions. Qualified never means unique.

Expand **Sessions** to inspect team/process/location facts, then **Identifiers &
evidence** for deployment, registry status, exact scoped HerdR IDs, PID and start
time. Long tab labels are visually truncated only on the card; full labels remain
in each session's details. Location paths are never inferred from repository or
ticket grouping, and no activity or completion state is inferred from open/registry
status. Repository columns are organizational groups, not workflow columns.

**Search this capture** matches deployment, ticket, repository, team/mode and
observed session/workspace/tab labels, case-insensitively. **Location** selects an
evidence disposition. These filters and pagination act locally on the last saved
capture, never collect again, and do not change its applied exact server filters.
They remain in effect after refresh. The page distinguishes a filtered-empty view
from a genuinely empty capture. Native details reset closed on a new render.

Groups sort deterministically; each global page renders at most 100 sessions, not
100 unbounded ticket cards. Pagination is hidden for a one-page result. A ticket
spanning pages shows its total matching session count and an explicit continuation
notice; Previous/Next reaches every matching row up to the shared 10,000-candidate
collection limit. No group is silently truncated. Counts follow the current local
view filters; capture coverage still describes the complete returned snapshot.

The page marks captures at least 60 seconds old **stale** (a display age threshold,
not a process-liveness verdict). During refresh, old rows are explicitly previous
observations. Failed refreshes retain that same historical capture, filters and
coverage; they do not become a new empty/current result. Server busy responses
require waiting for the existing capture to settle. Missing registry evidence
produces an unavailable view, never an implicit registry reset. Refresh can
reobserve an exit or move, but the page cannot promise ongoing liveness.

## Contract and capability map (PAP-286)

The dashboard is a separate read-only reader of PAP-281's exported `captureSessions`
projection (`ppa-sessions/v1`). It does not own a registry, infer activity, or change
process verification or HerdR mapping rules. See [the inventory contract](live-session-inventory.md)
for identity, privacy, coverage and observation-window semantics.

Existing surfaces reviewed:

- `session-capture.ts`: supported shared factual projection, fresh per call.
- `session-cli.ts`: exact filters, safe presentation and independent registry/process states.
- Agent API: broader authenticated agent operations; not a dashboard transport.
- `local-review-server.ts`: bounded loopback transport for review decisions, not a
  read-only inventory API. Its review/auth semantics must not leak into this feature.
- No existing dashboard page provides this verified projection.

Sinh selected the loopback/manual-refresh option during deployment d-9b3944 on
2026-11-25. This design observation is not independent Review or UAT.

## Local binding, privacy and trust

A dedicated foreground server binds only numeric `127.0.0.1` on an explicitly
selected port. It never launches a browser. Ordinary reads trust local OS users
and processes that can connect to the port. Unscreened patch text is a separate,
opt-in view that requires the local review key. Do not use this on an untrusted
multi-user host, publish it, proxy it, forward the port or treat loopback as user
isolation.

Exact Host validation prevents DNS-rebinding names. Cross-origin Origin and
Sec-Fetch-Site values are rejected. The JSON route also requires a custom request
header, so a cross-origin page cannot trigger collection through an image/form or
simple request. There is no CORS/preflight grant. These checks constrain browsers;
they are not authentication against local programs that can forge headers.

Apart from the Worktrees status POST, this listener uses GET, with no request
body, session controls, raw file routes, terminal contents or scrollback. The
optional raw diff key is accepted only on its unlock and committed-patch reads.
The static page, script and
CSS ignore incidental browser cookies: cookies for `127.0.0.1` can come from other
local ports. They are never used for identity, reflected, stored or set by this
server. Do not clear unrelated browser cookies to use the dashboard. The inventory
JSON route still rejects cookies; its bundled fetch uses `credentials: "omit"`.
Host, origin/fetch-site and custom-header guards remain unchanged.
All output uses no-store, nosniff,
no-referrer and a restrictive CSP/frame policy. No objectives, environment, launch
arguments, private process fingerprints or socket paths are added to the shared
projection. Ticket navigation keeps only the project/ticket URL and board
coordinates in browser history. No dashboard payloads are stored there or in
browser storage.

## Screened objective metadata

Sinh requested per-deployment objective previews on 2026-11-26 and selected compact
card previews with longer screened text in details. This extends the dashboard
reading scope only. The existing `ppa sessions` CLI and `GET /v1/sessions`
`ppa-sessions/v1` contract remain objective-free and unchanged.

`GET /v1/dashboard` returns `ppa-session-dashboard/v1`: `inventory` is the exact
shared snapshot, and `objectives` contains a separate metadata capture start/end
and a `byDeployment` map for only those captured deployment IDs. It uses the same
custom header, Host/origin/cookie/body guards, capture admission slot, deadlines,
no-store policy and response cap. No arbitrary objective-selection route exists.

The page reads this dashboard envelope and shows one compact objective line for
each deployment visible on the current ticket-card page, attributed by team and
deployment ID. It does not combine objectives just because deployments share a
ticket. The longer screened text is under **Identifiers & evidence**; an explicit
marker indicates when even that bounded text is truncated. Withheld/unavailable
states remain visible without any source prefix. Preview text uses text nodes,
not executable markup, and objectives are not added to local search. Refresh
failures retain objectives only with their original, labelled historical capture;
a new deployment never inherits an earlier deployment's objective.

Objective metadata comes from the existing registry's recorded objective, never
process arguments, environment, terminal content or launch-file backfill. It is
recorded metadata observed after the inventory window, not proof of the exact
current process instructions or current activity. Missing/unreadable metadata
preserves the inventory and produces an explicit unavailable state.

The reader bounds selections to 10,000 exact IDs, 500 deployment IDs per SQL batch
and 16,385 source bytes per streamed row. It reads BLOB bytes and decodes strict
UTF-8 rather than using SQLite text slicing, which can hide content after NUL.
Invalid UTF-8, inputs exceeding 4,096 JavaScript code units, and structured metadata
are wholly withheld. Complete bounded
input is screened before truncation, using built-in/local sensitive patterns and
the existing secret masker; path/slash-bearing values, controls, JWT-looking or
long opaque strings are also conservatively withheld. Screening/policy failure
never falls back to raw text. Available text is normalized to one line, limited to
1,024 code units, with a 180-unit preview and explicit truncation. Withheld and
unavailable results contain no prefix or source value. This conservative screen
can hide benign objectives and does not guarantee identification of all private
natural-language content. Local-process trust remains unchanged; do not publish
or forward this listener. No real objective text belongs in reports or logs.

## Transport and refresh

`GET /` and `GET /projects` serve the project dashboard. `GET /sessions-legacy`
serves the classic page with `/dashboard.js` and `/dashboard.css`.
`GET /v1/sessions` requires `X-PPA-Sessions: 1`. Allowed query parameters
are `deployment`, `ticket`, `repo` and `all=true|false`, each once. Exact AND filters
use the CLI validator; unknown or duplicate parameters fail before collection.
The sessions route returns exactly the shared `ppa-sessions/v1` JSON. The dashboard
route separately wraps it with screened objective metadata as described above;
process/location facts are not duplicated or reclassified. Failures use bounded
fixed codes, never arbitrary exceptions.

Each accepted refresh captures anew. No polling, cache, background collector or
lifecycle repair exists. At most one capture runs per server; overlapping requests
receive 503, including after a disconnected/timed-out caller until its capture
settles. A late result is discarded, never cached. Limits: 16 sockets, 8 KiB headers,
2-second header and 15-second overall connection deadlines, 32 MiB response cap.
The collector retains PAP-281's bounds. Synchronous OS reads cannot be preempted
by Node timers, so those deadlines are best-effort rather than a hard CPU/I/O bound.

The page must distinguish initial loading, refreshing, last successful capture,
stale data, unavailable refresh, incomplete coverage and empty filtered results.
Old rows remain labelled historical on refresh failure, never as a new observation.
Open means alive, not actively working; registry status stays independent.
Presentation groups exact repository/ticket associations while preserving each
session's original scoped HerdR identity or explicit no-location state. Large
views paginate without silently dropping sessions or concealing ticket continuation.
A capture is an observation window, not a promise that a process has not exited or
moved since then. Missing or ambiguous locations must not select a pane.

## Messages and compatibility

Previously there was no dashboard route. Now help explains its explicit listener
and local-process trust, startup reports `Local session dashboard listening at
http://127.0.0.1:PORT/`, invalid usage starts `Session dashboard not started: invalid
options.`, and listener failure starts `Session dashboard unavailable: its local
listener could not be established or retained.` Failure diagnostics use the
repository's bounded five-field formatter, never raw exceptions. Help, startup,
usage and listener failures are the affected CLI message categories. The page
separately explains loading, partial coverage, stale/history, empty and failed
refresh states. Plain output does not rely on color. The existing inventory table,
JSON schema, status/stream contract and OPA command surface remain unchanged;
PPA inventory help only links the new explicit dashboard help.

## Worktrees (PAP-390)

Open **Worktrees** for a registered project, including one without PA sessions.
The tab samples effective Treehouse setup and managed slots, not every Git
worktree. A ticket link appears only when the sampled lease and an exact ticket
in that project can be verified. The link opens the same ticket details popup
as the Tickets board. Close it or press Escape to return to the same row without
running another Treehouse status check. A dash means no active lease was
observed; **Unknown** means the association could not be verified. Samples at least 60
seconds old are marked previous, and an unsuccessful refresh clears the old rows.

Opening or refreshing this tab sends a guarded loopback POST for the selected
project. The packaged Treehouse status provider may update existing pool
metadata to clear a positively dead process owner. It does not create pools,
acquire or return leases, recover quarantined slots, or write checkout files.
Other views and v1 routes do not call this provider. No pool metadata, paths or
lease details are sent to the browser. There is no background refresh.

The provider supports physically attributable Git pools in the pinned Treehouse
state format. Mixed ownership, unsupported or changed evidence, and provider
failure are not empty pools. Retry after the reported condition clears; the
dashboard does not fall back to stock `treehouse status` or repair a pool.

## Project dashboard read contracts (PAP-386)

The landing page defaults to projects with verified-open sessions. Turn on
**Show all registered projects** to include projects without sessions, or open
them directly by their project links. Each project links to Overview, Sessions,
Tickets and Worktrees.
Overview shows exact counts where coverage allows, plus a bounded list of tickets
with verified blockers. Sessions group by scoped workspace and tab identifiers.
Tickets stay in their native stages and do not disappear when sessions end.

The classic view is still available from the sidebar and at `/sessions-legacy`.
`ppa sessions`, the v1 payloads, listener startup and the local trust model are
unchanged. The dashboard uses the same GET-only browser guards, manual refresh
and single read slot for `/v2/projects`, `/v2/project-sessions` and
`/v2/project-tickets`. Tickets can be paged with exact project and revision keys;
continuations read the latest in-memory revision without rescanning the store.
The active board and closed disclosure page independently; opening or paging
closed tickets does not replace the active cards. If another refresh replaced
that revision, select **Refresh observations**.

Projects, sessions and tickets record independent observation windows. A failed
refresh retains the last complete observation in that view as historical. A
partial session observation does not remove prior sidebar membership. Partial
counts show the positive number observed when known, explicitly labelled
partial; an unverified zero is shown as unknown. Expand **Why some counts are
incomplete** to see which sources could not be fully read.

- **Projects:** reuse PA's registered repository keys. The reader requires a
  declared registry and caps config files at 512 KiB each and the catalogue at
  512 projects. It exposes keys as labels; paths and descriptions remain private.
- **Tickets:** read existing canonical records only, with no lock, initialization,
  alias following, or raw ticket output. A read visits at most 16,384 directory
  entries and 8,192 ticket files, with 1 MiB per file, 32 MiB total, and a
  best-effort two-second read/recheck window. It refuses to publish a revision
  if it detects the store changing during recheck. This is an observation, not
  a transactional snapshot of the live store. Pages hold 32 cards, are bound to
  the project and in-memory revision, and never reread the store. Active counts
  use the same canonical stages as the cards, including blocked tickets; closed
  tickets are still available. A partial read returns observed cards but no
  complete totals. Up to 64 blocker IDs are shown per card; only a verified
  same-project target gives a closed or outstanding disposition.
- **Sessions:** verified-open facts come from the existing capture and final
  incarnation check. Project membership needs an exact registered association;
  workspace/tab grouping uses scoped IDs, not labels. Observe elapsed time on
  Linux from compatible boot uptime and `getconf CLK_TCK`, using the launch
  process's verified start ticks. The projection contains only rounded minutes
  (`0` means less than a minute) or unknown, never clock or process fingerprints.
  Activity needs a unique same-capture HerdR match and a stable reported state
  in both topology reads. It has a separate observation timestamp. Missing
  activity/timing does not change process liveness; incomplete topology does
  not by itself invalidate adequately covered process counts.

Each read records its own observation window and coverage. Unknown source
coverage must not be presented as a fresh zero. Source and Linux process tests
are not qualification of a supported isolated PPA/HerdR dashboard host.

## Read a project ticket (PAP-388)

Open the ID or title on any active or closed ticket card. The dashboard opens a
read-only dialog and sets an exact link such as `#/pa-platform/tickets/PAP-388`.
Open that link in a new tab to see the same ticket without the board behind it.
Use **Close**, Escape or browser Back to return to the board with both pages,
closed expansion, scroll and card focus restored. If another tab replaced the
listener's board revision, restored pages are historical and paging is disabled
until **Refresh observations**. If reloading discarded the board from memory,
Back explains that it is showing current pages rather than restoring your place.

Stage counts describe the whole board observation, not just the current page.
Active and closed each have their own page and range. Cards show **Age** in
completed 24-hour days since Created, not calendar days or time in the current
stage. The detail's **Age since creation** uses the same UTC reference on a
board-launched view; a direct link uses the exact ticket read time. Missing,
ambiguous, invalid or future creation times give **Unknown**.

The ticket detail uses the same guarded local GET slot at `/v2/project-ticket`
with exactly one canonical `project` and `ticket` selector. This reads only that
record and its bounded direct blocker references, not the board revision. Wrong
project, moved or missing records show not found; an uncertain read shows
unavailable with an exact retry. Ordinary slashes in ticket prose (such as
`before/after`) display as written. The dashboard still screens the whole field
for apparent paths, URLs and sensitive content before clipping it, with separate
not-recorded, withheld and unavailable states. Attachment and stored
development references are metadata only, not file links or live Git state.
Associated sessions are a separately timed, coverage-labelled observation matched
on both project and ticket. No ticket fields or session state can be edited here.

## Compare a branch (PAP-393)

In **Worktrees**, select a named branch to open **Branch Details**. Detached and
unknown branches are not links. The ticket link is separate: it opens **Ticket
Summary**, as do board cards and direct ticket URLs. Switch to **Branch Details**
in the ticket to compare a materialized linked branch from the same project. One
verified choice opens automatically; choose explicitly when multiple branches
are shown or link coverage is limited. Planned and foreign links are not choices.

Both views show the observed branch and base tips, ahead/behind counts,
branch-only commits, and changed files since the unique common ancestor. The
base is the configured develop branch, configured main (or `main`) if develop
is explicitly disabled, or the local `origin/HEAD` target (otherwise `develop`)
if develop is not configured. The reader prefers the exact `origin` tracking
ref; an absent tracking ref can fall back to the local head of the same name.
The view labels the fallback. Tracking refs are local evidence, not a remote
freshness claim. Equal tips mean no committed differences; counts and file
changes do not determine whether a branch was merged or a ticket is complete.

**All file changes** is the default. It shows a net diff per file from the
common ancestor to the branch tip. Open a file to see which branch-only commits
touched that exact path; select one to jump into its commit diff. This is path
history, not line blame or rename tracking. A change later reverted can appear
in the commit list without appearing in the net file view.

**By commit** lists commits above the file viewer, oldest to newest, with the
subject, short SHA, author, date, changed file count and text line totals when
available. Binary files do not contribute text line counts. Select a row to see
only that commit's changed files. Merge commits are compared with their first
parent; root commits are compared with the empty tree. The file tree filters
loaded file names without replacing the diff scope. Use **Load more commits**
or **Load more files** to continue a longer list.

Open a file for numbered unified diff rows. **Load more diff** adds rows to the
same observation. A file can have readable hunks with individual hunks withheld;
if the text cannot be qualified as independent hunks, the entire diff stays
withheld. Binary, unsupported, metadata-only and bounded-read states are separate.
If the ref or ticket association changes, refresh the same comparison; a missing
ref, incomplete history or non-unique common ancestor is not zero.
Uncommitted and staged changes are excluded. Dismissing the Worktrees pane
returns to its link and does not start a new Treehouse observation. Comparing,
retrying, switching tabs and expanding diffs do not fetch, switch a checkout,
edit files or modify worktree or lease state.

The guarded GET at `/v2/project-branch` accepts an exact registered project and
screened local branch name, plus the exact ticket when opened from Ticket Details.
Continuation reads use an observation token with an exact branch-only commit
selector or file index, not a caller path or Git revision expression. The listener
bounds work to one branch request at a time with a best-effort eight-second Git
read window, and rechecks repository, tips, screening and ticket identity before
publishing. Pages contain up to 20 commits or 40 file rows. In the default
screened view each committed Git patch is read within a 2 MiB input budget, with
numbered diff pages of at most 260 rows and 32 KiB of row data. A hunk with a
line over 4 KiB is not displayed.
The server checks complete bounded hunks and the retained content together before
publishing a page. This conservative screening can withhold benign text and cannot
guarantee detection of every secret. Do not forward or publish the local listener.

### Optional raw diff review

For a private review on the dashboard host, start a separate foreground listener
from a trusted terminal outside any PA deployment:

```sh
ppa sessions dashboard --port 8787 --raw-diffs
```

Generate a random, 64-character lowercase hex key locally (for example with
`openssl rand -hex 32` in your private terminal) and paste it into the hidden
prompt. Do not put it in a command argument, URL, or agent prompt. Open the
printed loopback address in your browser, go to **Branch Details**, and enter the
same key under **Raw diff review**. An unlocked tab may show secrets present in
committed patch text. The application makes no external request and does not log
or persist the key or patch. **Lock raw diffs**, reload, or close the tab to clear
its unlock. Stop the foreground listener with Ctrl-C when finished. Do not
proxy or forward this listener, including over a private network.

Raw mode streams committed patches without the default 2 MiB per-file cutoff or
content screening. Each request still has the normal Git deadline, page-size
limits, strict UTF-8 and hunk validation, and a 4 KiB displayed-line bound. A
continuation replays the same pinned Git diff and can still time out on a very
large patch. File paths, refs, ticket metadata, and commit metadata retain their
existing screening and scope checks. Binary files are not rendered as text.

## Scope exclusions and qualification

No start/stop/focus/attach, pane input, browser launch, deployment reconciliation,
registry/ticket/configuration writes or general Agent API exposure. Closing this
foreground server must not control any displayed session.

### Operator acceptance walkthrough (PAP-386)

On the exact candidate and an isolated fixture, open the printed loopback
address. Use keyboard navigation and repeat at a narrow viewport. Record the
candidate commit, fixture, viewport and pass/fail for each step:

1. From the landing page, enable **Show all registered projects** and open a
   project with no sessions. Verify that it still
   has an overview and board; back and forward should restore the exact scope.
2. Open a project with a mapped and an unplaced session. Check the workspace
   and tab hierarchy, elapsed text, separate activity badge and unknown state.
3. Find a blocked ticket without a session, then use the keyboard to expand
   the closed stages. On narrow screens, check that stage groups stack without
   making the page scroll horizontally.
4. With the fixture operator, fail only session refresh and refresh again.
   Check that ticket data stays current and previously observed session data
   is labelled historical. Recover with a complete session capture; projects
   that are no longer active should leave the sidebar, not All Projects.

### Ticket detail acceptance walkthrough (PAP-388)

Use a fixture with more than 32 active and 32 closed tickets. Page both groups,
open a closed card with Enter, and Tab in both directions. Dismiss with Escape,
Close and Back, then use Forward and paste the link into another tab. Verify
focus and board position, and check the historical and lost-position notices
when replacing the revision from another tab or reloading. Repeat at a narrow
width; compare card age with Created and Age since creation in the detail. Check
that a different project cannot show the ticket and that missing session evidence
does not hide its facts. Record the candidate, viewport and UTC age reference.

### Branch comparison acceptance walkthrough (PAP-393)

On the exact installed candidate and an isolated registered Git fixture, use a
named worktree with a verified same-project ticket. Give the branch two commits
and two changed files beyond a common ancestor, give the base one independent
commit, and include an unstaged or staged edit. Repeat at wide and narrow widths.

1. Use the keyboard to open Branch Details from the worktree branch. Confirm the
   base provenance, **2 ahead · 1 behind**, the two branch-only subjects and the
   two changed files. No base-only or dirty file should appear. Close the pane
   with Escape, then repeat with Close; record the returned focus and scroll.
2. Use the separate worktree ticket link, a board card and the direct ticket URL.
   In each, check that Ticket Summary opens first with the ticket's original data.
   Switch tabs and compare the facts to step 1. Verify that a ticket with multiple
   eligible links waits for selection and a planned link does not open a read.
3. In **By commit**, verify the list above the files, metadata and line totals.
   Select a commit and confirm that unrelated files are absent. Switch to **All
   file changes**, expand a net file and follow one of its commit links. If the
   fixture includes a reverted debug file, it should only appear in commit diffs.
4. Expand a safe file and one expected to contain a withheld hunk or binary
   content. Try **Load more diff** on a long text file. Confirm that admitted
   text is literal and unavailable content does not remove other admitted hunks
   or the summary. With the fixture operator, remove the local branch ref, retry,
   and confirm that missing is not clean; restore the ref and retry.
5. Record commit, installed build, fixture, viewport, observer, and an actual
   disposition for each step. Keep human UAT and independent review separate.

For automated source-build reproduction, run
`scripts/dev/project-branch-browser-fixture.mjs` with an absolute Chrome binary
and the confirmed interactive diff-review mockup mounted read-only in a disposable browser
namespace. The runner uses the real built listener and disposable Git/ticket
state with a synthetic Treehouse provider projection. Its screenshots and network
counts do not qualify the installed wrapper or provider.

Use synthetic evidence only. A screenshot or automated browser run does not
record these operator results.

Positive/negative checks cover exact projection parity, filters, hostile HTTP
requests, concurrent refresh/disconnect, capture failure/deadline, PID reuse,
concurrent exit/move, unavailable HerdR, stale/empty/large UI states and safe text
rendering. Source and loopback fixtures are not installed verification, actual
HerdR topology observation, browser usability, independent Review or human UAT.
