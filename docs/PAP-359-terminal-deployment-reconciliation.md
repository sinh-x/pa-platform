# Terminal Pi deployment reconciliation

PAP-359 adds **original-launch no-start evidence**, not a general terminal-owner bypass.
Source support is not installed verification, security acceptance or authority to repair production records.

## Supported scope

New foreground CLI Rogue-One Pi/PPA launches with a ticket and no retained execution,
workflow, parent, lease, capacity or resume claims can record native launch evidence.
Selected ticket-worktree correlation is allowed; it does not grant checkout custody.
Canonical registry `repo_root` and the runtime worktree remain distinct identities.

The original launcher writes a durable journal bound to its incarnation and exact
immutable registry start. Immediately before process creation, the adapter seals
`prepared -> attempting`. Even a thrown spawn or a missing PID then remains
**unknown**. If the original launcher reaches terminal publication without crossing
that boundary, it can seal `prepared -> no-start`. If recording is interrupted,
missing, corrupt or conflicting, there is no inferred no-start disposition.

Preflight probes are not the target Pi session. Their existing synchronous/bounded
lifecycle remains unchanged. No-start proves that the target session creation
boundary was not crossed; it is not an inventory of unrelated host processes.

## Read-only inspection

From the registered primary repository or an authenticated registered worktree:

```text
ppa pi reconcile-terminal --repo KEY --ticket TICKET --deployment-id ID --json
```

Arguments select an exact tuple, never paths, PIDs, actor identities or proof.
The target ticket must belong to the selected registered project. Existing-only
readers do not initialize a registry or backfill launch facts.

The versioned result is `eligible`, `reconciled` or `blocked`. `cause: unknown`
means release is unproven, not that a process is known live or known dead.
An eligible inspection carries an observation digest; it is **not a release**.

## Native operator reconciliation

The operator may type the same command with `--apply` **directly into an idle,
authenticated foreground Rogue-One Pi session** in the same registered project.
This is native interactive input, not a shell command or model instruction.
The native dialog names the exact deployment/project/ticket and observation digest.
Decline, disconnect, shutdown, RPC/extension input, changed session/process identity
or stale evidence cannot reconcile anything. Shell/model `--apply` always refuses.

After confirmation, the native owner reauthenticates and replays the launch,
current projection and full bounded event history under a SQLite IMMEDIATE
transaction with FULL synchronous durability. It compares the confirmed snapshot
and appends one separate release record. Exact retry after response loss returns
the original disposition without replacing its actor or timestamp. Changed intent
or changed registry evidence fails closed. Original terminal outcome, events and
ticket association are not rewritten.

Status/admin custody consumes only a reconciled disposition that still matches the
original proof and current snapshot, under the existing ticket write mutex. Pending
workflow/document operations and independent owners still block. Comments already
use separate append-compatibility admission; this change does not reintroduce a
liveness requirement for comments or change their authority.

## Deliberately blocked histories and remaining work

- Legacy records without this original journal, including incident `d-e54c40`,
  cannot be backfilled from summary text, a terminal label, age or missing files.
- Spawn-attempted or interrupted launches remain unknown. This implementation does
  **not** provide spawned-then-exited settlement from authentic historical child
  identities. That additional native proof contract and positive qualification
  remain unfinished PAP-359 work, not an implied pass.
- Live/reused/unreadable PID evidence is never converted into no-start. Existing
  valid-PID custody guards remain; unusable PIDs fail closed.
- Other teams, background/resumed sessions and protected execution owners retain
  their own settlement responsibility. Existing `inspect-recovery` and
  `reconcile-child` contracts are unchanged.

Never edit protected registry/ticket/sidecar records, invent a PID, detach history,
return a lease or use broad sweep/clean as this recovery path. Reconciliation grants
no workflow approval, execution permission, ownership transfer or downstream launch.
A separately authorized installed repair must first establish genuine original
owner proof. Retry only an independently authorized current ticket request; do not
replay a stale incident comment merely because custody changes.

## Message review

New public paths: Pi CLI help/inspection/application refusal and native interactive
confirmation/result messages. Existing JSON and exit/stream contracts are not
rewritten; the new command has its own `pa-terminal-deployment/v1` result, exits
0 (inspection/reconciliation result), 1 (blocked), 2 (usage), stdout result and
stderr usage. JSON output is not mixed with prose. Blockers use one five-field
bounded plain-text envelope, without arbitrary exception text or process probes.

Before: terminal missing-PID administration stopped with `TICKET_STATUS_OWNER` and
no supported general reconciliation path.

After, unproven history: “Deployment reconciliation was not applied.” The reason
states proof is unavailable; the operator is asked for read-only inspection of the
same original evidence. Retry needs native eligibility and exact confirmation.

After, eligible inspection: “No-start proof found. Inspection is read-only; process
release has not been reconciled.”

After, reconciled: “Native no-start release is recorded. Original deployment outcome
and ticket association are unchanged.” Independent admission checks still apply.

Structural/NO_COLOR tests are not human readability acceptance. Focused/full source
checks, independent exact-candidate review, installed qualification and human UAT
are separate evidence; consult the deployment report for actual results.
