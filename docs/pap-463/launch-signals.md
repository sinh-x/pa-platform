# PAP-464 launch signal contract v1

This contract covers ordinary tracked launches in interactive and headless modes.
A row describes what a consumer may conclude when evidence arrives. Registration
alone proves no delivery. The local trials use host doubles. Installed host
versions, trust, timing and actual signal delivery still need qualification.

## Identity and order

The supervisor owns the saved start and the runtime process identity. A channel
belongs to one deployment and launch generation. The owner verifies the socket
peer, process birth, runtime, role and physical checkout each time it admits or
delivers work. A new launch has a new owner even when the transcript is reused.
Nested launches discard the inherited channel. Shell helpers must connect
through a supported process chain. An unknown wrapper cannot establish identity.

The consumer invalidates its pending selection before a switch. A new selection
needs fresh proof even when the selected text or branch is identical. A display
can request a projection. It cannot change tasks, confer tool access or update
a transcript pointer. Named same-user inspection with `pa status <id>` or
`pa context --deployment <id>` grants no automatic access.

| Signal | Pi | Claude Code | Codex | What the reader can use |
| --- | --- | --- | --- | --- |
| Start | session_start | SessionStart on original list | Trusted startup observation when selected | An authenticated initialization can establish an empty list once. A later one preserves the committed list. |
| Refresh | Todo list and context refresh | Status command and context | Scoped footer and context | Require the current owner and recheck after delayed work. A missing startup leaves Codex waiting for the first add. |
| Mutation | Todo operation ID | Successful correlated TaskCreate or TaskUpdate with independent source sequence | Tracked task CLI | The writer resolves the predecessor under lock. Exact retries retain one committed effect. A changed payload conflicts. |
| Switch, resume or fork | Before-tree, before-switch and before-fork invalidate. Tree or session start refreshes. | SessionStart or SessionEnd invalidates. Verify list identity independently of conversation ID. | The scoped provider supersedes the prior read and rechecks the live launch. | Only a verified same-launch selection can reuse current history. Returning to X after Y cannot revive an old X response. |
| Turn end | turn_end | Stop | End of a response | No settlement authority. |
| Unload and exit | session_shutdown | SessionEnd when delivered | Provider close when delivered | Retire old work. Only the supervisor records termination and disposes owned endpoints. A crash may omit every end signal. |

## Missing evidence

* **Absent** means no callback was selected or delivered. Skip the duty. Never
  infer a new empty list, a deletion or a cancellation from absence.
* **Rejected** means there is a known conflict such as another launch, invalid
  role, wrong checkout, terminal edit or protected deletion. Preserve history.
* **Unverifiable** includes unavailable credentials, an unknown native sequence,
  a mixed scan, a lost reply or an expired callback. Hide private information
  when ownership is unknown. With verified ownership a stale save may show its
  save time with a stopped clock. Resolve the outstanding operation before retry.
* **Unsupported** includes unobserved native resume and fork signals and hosts
  without stable source revisions. An adapter test establishes only the local
  mapping. It does not qualify a native host.

Claude needs an independent owner observation spanning identity, membership,
operation and ordered revision. A directory scan or a successful tool response
alone cannot supply that guarantee. A restored source consumes its sequence
while preserving the PA snapshot. A separate `cpa task cancel <id>` changes PA
history only. The installed source provider remains unqualified.

### Claude owner observation v1

Without an ordered reader, PA warns at launch and omits task updates. Native
Claude tasks still work. PA makes no reservation for them. The positive
adapter tests supply a fixture reader.

The installation owner supplies `nativeReader` to the foreground or detached
supervisor. Its synchronous `read(list)` returns an independently verified,
complete observation or no value. Keep this reader local and bounded. Never
load it from a callback argument, deployment file or inherited environment.

The source must attest its identity, launch generation, list, conversation,
positive sequence, clean scan, successful operation and result ID. It also
supplies the full rows, including dependencies and metadata, and an explicit
restoration flag. The writer compares the observation on both sides of row
validation under lock. Each new event advances the same source by one. Row
enumeration order and callback arrival provide no sequence evidence. A missing
or inconsistent observation leaves the reservation unresolved. A later
matching result can reconcile that intent. The owner must supply the reader
again on a detached launch. A callback alone cannot establish freshness.

## Automatic views and exact inspection

Every automatic view uses the current launch owner. A nested launch that
inherits another launch's IDs receives none of that launch's tasks, objective
or ticket, and it cannot change them. Its own IDs show its own list. A person
or program can still name another deployment to inspect it. That read changes
nothing.

`context --json` adds `todo.notice`, and `todo.frozenAt` when a save time is
known, if the launch owner cannot prove that the list is current. Treat those
rows as history. The other fields are unchanged. An older Pi save without a
launch task owner keeps its existing JSON fields. Its text view shows the save
notice.

A Codex task command creates a new operation ID each time. After an uncertain
result, read the list before you try again. Pi Todo and Claude native events
carry a stable ID, so the same operation can be delivered again without a
second effect.

When a tool check reaches its deadline, PA blocks that call. If a native task
call was already reserved, the list stays withheld until its owner supplies a
matching result.

## Tool decisions

Each check reads the installation's withdrawal list before and after it runs.
The [release guide](hook-releases.md) describes that list. [Qualification](qualification.md)
lists the host observations that are still open.

An active check must produce a timely native decision before effects. An
expired, malformed, lost or revoked result denies the operation. A subsequent
call needs a fresh decision after the failed worker retires. Healthy calls
can overlap on separate connections. The synthetic 1,500 ms
window reserves 200 ms for startup and 300 ms for response, leaving 1,000 ms
from entry. Measure the complete invocation separately. The Claude status
command has a separate 500 ms limit from invocation through exit. Its entry
starts a monotonic clock before renderer imports. Git has at most 100 ms and
stops by 350 ms from entry. Input and lookup stop by 400 ms, leaving at least
100 ms for startup overhead, output and exit. An expired lookup cannot supply
verified task data.

Each list read hashes every saved revision again. A process remembers which
exact chains it has verified, so an unchanged long history does not repeat the
full comparison. A changed byte always requires full verification.
The limits use elapsed time. A saturated computer can delay a new process long
enough to show `PA unavailable` or `git ?`. PA never shows older task data instead.
