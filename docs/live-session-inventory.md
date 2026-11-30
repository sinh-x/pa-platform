# Local PPA session inventory

`ppa sessions` lists verified-open local Linux PPA/Pi processes alongside agent reports from reachable local HerdR sessions. Each invocation reads existing registry candidates and launch fingerprints, Linux process metadata, and available local HerdR servers again. It does not use the old registry display cap or require registry status `running`. In a managed foreground Pi terminal, [Agent Context](pi-pa.md#agent-context) offers the same read-only list with Alt+A or `/pa-agent-context`.

```sh
ppa sessions
ppa sessions --ticket PAP-281 --repo pa-platform
ppa sessions --deployment d-123abc --json
ppa sessions --all
```

Filters are exact AND intersections. `--ticket` uses the current registry association. `--repo` uses the canonical configured repository key matched to the recorded primary root, never directory-name inference. Unknown repository keys cannot match a repository filter. `--help` performs no collection. OPA does not offer this command.

## Reading the result

The plain-text list sorts by project, scoped location, then deployment ID. It shows the observation window, registry and process facts where established, and rechecked HerdR `ppa-pi` reports. Duplicate names are distinguishable by HerdR session, workspace, tab, pane and terminal IDs. HerdR focus is local to each HerdR session; it does not identify the caller. `idle`, `working`, `blocked` and `done` describe what HerdR reported, not what the deployment did. Unknown states stay unknown.

A report without a verified deployment association is still useful: you can see its location but it does not gain a deployment ID, ticket, or verified liveness. A reported folder is a screened directory basename, not a registered repository key or identity. CLI exact filters narrow the registry candidates and omit report-only rows. `--all` additionally shows registry diagnostics. An ambiguous match is not attributed to a deployment. When coverage is incomplete, a directly rechecked match is labelled qualified, not a uniqueness claim. HerdR discovery covers reachable local protocol-22 sessions in PPA's existing roster; it is not limited to the workspace of the foreground caller and never queries remote machines.

`--json` still emits one unchanged `ppa-sessions/v1` process document with the effective filters, capture times and coverage reasons; it does not include report-only rows or new activity fields. The dashboard also retains that process projection. Neither CLI format includes raw objectives, paths, titles, arguments, environment, boot IDs or terminal contents. Display metadata is bounded and screened; sensitive-looking metadata is withheld.

**Open means alive, not actively executing work.** Waiting, blocked and completed-work-but-still-open sessions may all be open. Registry status is a separate recorded fact, not liveness or acceptance.

Only a matching existing private Pi launch record plus a rechecked non-zombie Linux incarnation is `verified-open`. A bare registry PID is insufficient. Missing/malformed/inaccessible evidence remains `unverified`; mismatched incarnations, zombies/dead states and established exits have separate diagnostic states. Procfs absence on a hidden or unreadable mount is not proof of exit. Default output omits nonverified candidates and counts them; `--all` exposes their reasons and separately labelled candidate PIDs. No identity records are created or backfilled.

HerdR mapping uses live foreground process ancestry and repeated scoped topology/process observations, not CWD, pane title, agent status or PID existence alone. A foreground shell does not attribute its background jobs. Pane IDs are only meaningful within the reported session/workspace/tab scope.

| Location state | Meaning |
| --- | --- |
| `mapped` | One stable observed process match with complete in-scope collection. |
| `qualified` | One directly rechecked match, **observed with HerdR coverage incomplete**; uniqueness is not established. |
| `ambiguous` | Multiple stable scoped process matches; no location selected. |
| `unmatched` | Complete in-scope scan without a foreground ancestry match. Non-HerdR sessions remain visible. |
| `unknown` | Missing, unstable, unavailable or incomplete evidence prevents a location claim. |

A pane move, replacement, rename, process change or server disappearance during recheck suppresses the unsettled mapping. Agent reports use a second observation of the scoped terminal and the final roster. A report that disappears or is replaced during recheck is not shown; a stable report with unverified process evidence can still appear as a report only. A subsequent invocation collects anew; no cached rows are shown. Even a complete capture describes an observation window, not a lock or a guarantee after return.

## Limits and failures

The first version supports local Linux and HerdR protocol 22. It reads at most 10,000 newest eligible registry candidates, 64 roster sessions, 1,024 panes overall, 64 ancestry levels, bounded socket payloads and a nominal ten-second observation window (three seconds initial processes, eight seconds topology, ten seconds final process recheck). HerdR process-info reads use at most eight concurrent read workers. Discovery uses at most the first two-thirds of the remaining topology window, reserving the last third for direct hit rechecks and the final roster read. In-flight topology rechecks are shared per endpoint. This avoids serial pane scans starving verification without extending the observation window. Synchronous local filesystem/SQLite operations may exceed the nominal window. Reaching a cap or deadline discloses incomplete coverage rather than claiming absence; a directly rechecked hit with an incomplete scan is only qualified, never a uniqueness claim. Missing launch records deliberately undercount the verified-open view. Other runtime/host variants and background attribution without evidence are unsupported.

No HerdR installation, stopped/inaccessible servers, malformed replies, concurrent exits and collection timeouts preserve independently verified process rows with honest location limitations. Partial and empty captures exit 0. Invalid options or a fatal required local metadata read exit nonzero, emit a bounded safe diagnostic to stderr, and emit no inventory rows. Successful JSON is exactly one stdout document with no appended prose.

The command does not start/attach/focus/rename/stop sessions, send input or signals, reconcile deployment lifecycle, modify registry/tickets/configuration, or create a daemon. It uses existing-only read-only registry access and directly connects only to existing current-user local HerdR sockets. The list command exposes no remote or dashboard endpoint. Its exported `captureSessions` projection is also used by the separately selected [local read-only dashboard](local-session-dashboard.md) (`ppa sessions dashboard --port PORT`). Starting that foreground listener is explicit and separate from inventory collection.

## Message examples and verification boundaries

Before PAP-333, `ppa sessions` listed verified processes and locations, but did not show HerdR's activity or reports without a verified process association:

```text
Local PPA/Pi session inventory: 1 verified-open process(es).
Open means alive, not actively working or completed. Registry status is separate.
```

After (excerpt from the two-agent example, with no verified deployment association):

```text
Local PPA agents and sessions: 0 verified-open, 2 reported by HerdR (counts can overlap).
HerdR activity is not task progress. Open means alive at capture; registry status is separate.

pa-platform (reported folder) | Agent: ppa-pi | HerdR activity: idle | HerdR focus: not focused
  HerdR: local / workspace w1 / tab w1:t0 / pane w1:p49 (terminal term_1)

pa-platform-config (reported folder) | Agent: ppa-pi | HerdR activity: working | HerdR focus: not focused
  HerdR: local / workspace w2 / tab w2:tQ / pane w2:p2Q (terminal term_2)
```

Empty output explains that no matching agents or sessions are shown and offers removing filters or `--all`. If no local HerdR session is running, or HerdR is unavailable, process rows can still appear. Partial results explain what was not established and how to run another read. Help, list/empty and partial warnings changed; the existing usage/fatal diagnostics, exit codes, streams and unrelated status/registry messages are unchanged.

Source fixtures and software checks do not establish installed rollout, independent human readability or UAT acceptance. Those require separately recorded candidate-bound observations. No release, installation or lifecycle completion follows from this feature's source delivery.
