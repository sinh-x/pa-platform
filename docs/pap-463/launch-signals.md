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
| Start | session_start | None. The supervisor starts looking at Claude Code's list. | Trusted startup observation when selected | An authenticated initialization can establish an empty list once. A later one preserves the committed list. |
| Refresh | Todo list and context refresh | Status command and context | Scoped footer and context | Require the current owner and recheck after delayed work. A missing startup leaves Codex waiting for the first add. |
| Mutation | Todo operation ID | None needed. PostToolUse names the changed task so that the supervisor looks at once. | Tracked task CLI | For Pi and Codex the writer resolves the predecessor under lock. Exact retries retain one committed effect. A changed payload conflicts. For Claude Code PA only copies the list. |
| Switch, resume or fork | Before-tree, before-switch and before-fork invalidate. Tree or session start refreshes. | None. The list belongs to the launch, not to a conversation. | The scoped provider supersedes the prior read and rechecks the live launch. | Only a verified same-launch selection can reuse current history. Returning to X after Y cannot revive an old X response. |
| Turn end | turn_end | Stop | End of a response | No settlement authority. |
| Unload and exit | session_shutdown | SessionEnd when delivered | Provider close when delivered | Retire old work. Only the supervisor records termination and disposes owned endpoints. A crash may omit every end signal. |

## Missing evidence

* **Absent** means no callback was selected or delivered. Skip the duty. Never
  infer a new empty list, a deletion or a cancellation from absence.
* **Rejected** means there is a known conflict such as another launch, invalid
  role, wrong checkout, terminal edit or protected deletion. Preserve history.
* **Unverifiable** includes unavailable credentials, a lost reply or an expired
  callback. Hide private information
  when ownership is unknown. With verified ownership a stale save may show its
  save time with a stopped clock. Resolve the outstanding operation before retry.
* **Unsupported** includes unobserved native resume and fork signals and hosts
  without stable source revisions. An adapter test establishes only the local
  mapping. It does not qualify a native host.

### Claude Code's own list

Claude Code owns its tasks. PA gives each launch a list ID of its own and the
supervisor looks at that list every second. Each look runs in a small separate
reader process, and one last look follows when the session ends. The result is a
copy for displays. No approval, tool check or ticket step may read it. PA never
writes to the list. Close or delete a task in Claude Code.

The duty `claudecode.accepted-task-events` tells PA the number of a new, changed
or deleted task. PA then looks at once. Without that duty or without a selected
release the list still works, and a change shows up to a second later. The launch
warning therefore does not name it.

When no look succeeds for five seconds, or a reported task is not in the list,
displays say that PA cannot read the list and stop its clocks. Fifteen seconds
after the last look they say that PA no longer updates it. They keep saying so
after the session unless PA itself saw the end and saved the list then. In a narrow
terminal the status line shortens these sentences to `Unreadable since 10:15 UTC`
and `Not updated since 10:15 UTC`.

In `CLAUDE_CODE_ENABLE_TODO_TOOLS` only `1`, `true`, `yes` and `on` switch the
task tools on, in any letter case and with spaces around them. Without a value
PA sets `1`. Any other value, also an empty one, switches them off: PA starts no
reader, and instructions and displays say that this session has no task tools.

A new Codex list without a saved file reads "Waiting for first task". A damaged
one reads as unavailable or unconfirmed, never as waiting or empty.

## Automatic views and exact inspection

Every automatic view uses the current launch owner. When that owner does not
answer in time, a Claude Code view reads the list that PA saved for the same
launch. A nested launch that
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
result, read the list before you try again. Pi Todo operations carry a stable
ID, so the same operation can be delivered again without a second effect.

When a tool check reaches its deadline, PA blocks that call. PA keeps looking at
Claude Code's task list, so a blocked task call leaves the shown list unchanged.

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
100 ms for startup overhead, output and exit. For Pi and Codex an expired lookup
cannot supply verified task data. Claude Code's status line waits 100 ms for the
owner and then reads PA's saved list of the same launch. PA renews that list at
least every 5 s. When it is 15 s old, the line says that PA no longer updates it.

For Pi and Codex each list read hashes every saved revision again. A process remembers which
exact chains it has verified, so an unchanged long history does not repeat the
full comparison. A changed byte always requires full verification. Claude Code's
list is one replaced file without a history, so its read checks only that file.
The limits use elapsed time. A saturated computer can delay a new process long
enough to show `PA unavailable` or `git ?`. For Pi and Codex PA never shows older
task data instead. For Claude Code it can show the saved list described above.
