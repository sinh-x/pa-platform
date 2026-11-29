# Terminal Pi deployment reconciliation

PAP-359 recognizes **original-launch no-start evidence** and one narrow type of **post-spawn closure**. It is not a general terminal-owner bypass.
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

Use the separate `ppa pi reconcile-terminal-settlement --repo KEY --ticket TICKET --deployment-id ID --json`
route for `pa-terminal-settlement/v1` and `cause: settled-after-spawn`. It requires
an immutable selected PPA/Pi build and an original capture of the actual supervisor
and stopped native child before PID publication. A private native receipt plus the
supervisor's wait proves the only child was reaped before it could dispatch Pi.
The original PTY supervisor must also be reaped. The receipt channel closes before
Node or project code could run or delegate work. If dispatch was attempted, a PID
was published, or the lifecycle or wait is incomplete, this proof is unavailable.
Ordinary PTY exit, absent processes, timeout, and terminal markers do not qualify.
The existing no-start v1 command does not reinterpret that proof as no-start.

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

For settlement, use `--apply` on the settlement command through that same native
foreground confirmation. It binds the exact captured gate observation and rechecks
caller and target under the ticket mutex and SQLite writer reservation. After an
unconfirmed apply, inspect the same tuple before requesting another effect.

## Ticket administration policy

A deployment with terminal registry status (`success`, `partial`, `failed`,
`crashed` or `dead`) and **no recorded PID** does not compete in the ticket
status and field administration custody check. This applies to all such records,
including legacy histories, without an age cutoff or a reconciliation command.
It is a ticket admission rule, not proof of process exit. It records no release,
rewrites no deployment history, and does not free any lease, checkout, capacity,
or workflow ownership. A nonterminal status or invalid recorded PID still blocks;
a valid recorded PID still follows the existing process-entry check.

The ticket mutex and a separate SQLite writer reservation cover the checks through
final ticket/audit publication. A late PID write must serialize before admission
or after publication. This is not an atomic commit across SQLite and the filesystem;
existing ticket intent recovery still owns partial effects. Pending workflow/document
operations and independent owners still block. Comments use separate
append-compatibility admission and are unchanged.

## Limits of native process reconciliation

- Legacy records without this original journal, including incident `d-e54c40`,
  cannot be backfilled from summary text, a terminal label, age or missing files.
- Once Pi dispatch is attempted, runtime custody and delegation are not enclosed
  by this gate. Even a verified supervisor exit does not prove that a detached
  child or delegated custodian settled. Those histories remain unknown.
- Native process proof is separate from ticket policy. Legacy and dispatched
  histories may still return `unknown` from inspection even when they no longer
  block a ticket write. Live, reused or unreadable PID evidence is not no-start.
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

Ticket CLI/API custody diagnostics: previously, both missing and invalid PID
records could stop the write with “A terminal deployment record has no usable
process ID.” Now, a terminal record with no PID does not produce a custody error.
A malformed recorded PID still blocks with “A terminal deployment has an invalid
recorded process ID.” The existing error code, stream/HTTP conventions and owner
inspection guidance are unchanged.

After, unproven history: “Deployment reconciliation was not applied.” The reason
states proof is unavailable; the operator is asked for read-only inspection of the
same original evidence. Retry needs native eligibility and exact confirmation.

After, eligible inspection: “No-start proof found. Inspection is read-only; process
release has not been reconciled.”

After, reconciled: “Native no-start release is recorded. Original deployment outcome
and ticket association are unchanged.” Independent admission checks still apply.

The settlement command has the same exit and stream pattern, with its own
`pa-terminal-settlement/v1` keys and no changes to no-start JSON. Before, no
native command could distinguish a reaped pre-dispatch gate from an unproven
missing PID. After, eligible inspection says “Native closure proved: the selected
supervisor and child were reaped before Pi could run. Inspection has not recorded
a release.” Blocked and unconfirmed apply are distinct: “Deployment settlement
outcome is unconfirmed. Do not repeat the apply yet.” Next is exact read-only
inspection, not blind replay.

Structural/NO_COLOR tests are not human readability acceptance. Focused/full source
checks, independent exact-candidate review, installed qualification and human UAT
are separate evidence; consult the deployment report for actual results.
