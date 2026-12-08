# Native Pi Builder Manager coordination

PAP-392 adds ticket-scoped coordination and the direct sequential phase lane to PPA. This is a source contract for PAPC-118/PAPC-120 and a qualification checklist, not a rollout or a record of installed acceptance.

## Launch and status

Use the configured `builder/manager` route from the registered canonical checkout on its configured develop branch. The launcher requires the exact project ticket, an operator foreground terminal, and the selected bundled Pi. Background, resume, force, selection-only worktree intent, inherited managed callers and fallback Pi cannot obtain a Manager binding. Do not implement in canonical develop. There is no canonical source mutation lease, ambient source tool, shell, or MCP on this route. This does not provide general filesystem isolation from the account operator or unrelated software.

`ppa pi builder-manager status --repo <key> --ticket <ID> [--json]` is read-only. `pa_builder_manager` action `status` reports the current caller's binding inside the admitted session. Status distinguishes `unbound`, `bound-to-caller`, `live-contention`, `proven-stale`, and `unknown`. Status is not authority. A subsequent native launch checks generation and owner lifetime again. PID reuse, unverifiable namespace/boot, unreadable state, and inconsistent records are not a reason to retry with force or delete evidence. One successor may bind only after a comparable positive process-absence observation. This does not settle any phase writer, reservation, or checkout.

## Direct phase contract

The Manager tools use the original `runId`, `subjectSha256` and `decisionId` from the exact native package. An attachment, approved analysis package, or ticket status alone is not the approved requirements/UAT pair. The workflow owner must have issued the matching decision, published the primary requirements and linked UAT, and queued the ticket with source, check and local-commit permissions. The requirements document must contain exactly one ordered roster bound by its approved content digest:

````markdown
```pa-builder-manager-phases
{"schemaVersion":"pa-builder-manager-phases/v1","phases":[{"phaseId":"prepare-fixture","paths":["src/example.ts"],"criteria":["FR-01","AC-01"],"checks":["command-01"]}]}
```
````

Phase IDs are unique and the roster is applied in listed order; there is no reordering by chat. Paths, criteria and check IDs must be in approved scope, and the block may not carry commands. Exactly one such block is permitted, it must be at the top level of the document (never quoted inside another code fence or an example), and a prose mention of `pa-builder-manager-phases` itself holds admission. The block is strict JSON with no duplicate or unknown keys, at most 64 KiB and 1–32 phases. Because the block is part of the approved requirements bytes, changing it needs a new approved revision; editing it in place invalidates the existing decision.

**Producer dependency.** The current review-bundle producer has no native roster field, so the requirements producer must emit this block for Manager tickets (PAPC-118/PAPC-120 own that change). Until an approved package carries it, `status` and `attempt` remain usable, while `checkout`, `reserve-direct` and every phase effect stop at `manager-phase-roster`. Do not copy the block from another ticket or revise an already approved document in place to add it.

`checkout` verifies reuse of a clean, attributed Treehouse checkout on the exact linked branch, base and current accepted start. This route does not allocate or materialize a missing checkout; use a separately authorized checkout owner before retrying. `reserve-direct` accepts an original request ID and only the next approved phase ID. The original request and assignment are immutable after admission. The ticket slot is shared with existing Builder capacity, including the separate foreground phase-worker primitives. A retained worker blocks the Manager writer, and a retained direct slot cannot go through child dispatch.

`read` and `write` operate on an assigned relative text path and return a SHA-256; writes compare the expected digest (`null` for a new file). `commit` creates a local commit once; `check` runs the exact approved isolated check batch against that commit. Neither command takes a free-form path, ref, command, or worktree from chat. The Manager runs these tools in the same session; the explicit effect context is the admitted linked checkout even though the conversation stays rooted at canonical. There is no separate Implement deployment in the direct lane.

## Interruption and handback

Use `attempt` with the original `deploymentId` and `requestId` to see retained custody or accepted result. `reconcile` on a direct attempt verifies the original commit, approved check inputs, terminal isolated check receipts and current custody before sealing acceptance and releasing its matching phase slot. It never reruns a check or commit. If the old Manager is gone and a check or writer cannot be settled, both attempts to replay the original phase and requests for a new phase remain blocked. Preserve the checkout, refs and records. The accepted SHA is the sole next-phase start. A phase receipt is not independent Review, human UAT, merge approval, rollout, or permission to return a checkout.

The live `delegate` action refuses before creating a hold: the Manager's supervised background worker launcher and settlement are unavailable. It claims no capacity, starts no process and grants no writer. `attempt` and `reconcile` can still inspect any original retained intent; neither starts nor settles it. The internal intent owner supports one retained request for the next approved ordinal, including after a checked and accepted direct phase. It refuses a competing direct or worker slot; once an intent is retained, direct admission for that ordinal remains blocked. The bundled Pi host can load the foreground protected worker factory through its fixed extension entrypoint; that route cannot consume a background reservation. Background delegation has a separate custody step: the active Manager reserves the exact original phase on the shared slot and can bind only its own stopped supervisor child. The same permit stays occupied, and the binding sends no start signal. `attempt` distinguishes `manager-reserved` from `supervisor-bound`; neither proves a worker ran or was released. The intended supervisor may finish the original phase after Manager exit. A replacement Manager may not dispatch again until native terminal, check, commit and release evidence is reconciled. There is no production background worker start or settlement yet; generic resume is not delegated recovery.

PAPC should distinguish coordination, writer admission, accepted phase, and downstream approvals in its instructions. Do not advertise Manager-initiated delegated launch or delegated settlement on this candidate: original delegated attempts are inspectable and retain existing exclusion, but the Manager route does not dispatch or release them.

## Paired qualification (not performed by documenting it)

Use an isolated operator-approved fixture; record the exact PAP source/build and selected bundled Pi and PAPC commit/digest. Use separately approved documents and a clean, attributed checkout. Verify the following independently of source tests:

1. Eligible foreground launch, status, and a same-session direct phase. Compare canonical HEAD/index/files and registry launch count. Try wrong root, branch, project, ticket and foreground origin. Verify missing, revoked or mismatched inputs block dependent actions while status remains available.
2. Live contention, two contenders at one observed generation after positive stop, original request readback, old-generation denial, no authority from an unknown or corrupt observation, and no side effects from the loser.
3. Interrupt a direct phase before check settlement and again after a verified check. Show the retained writer, blocked restart before proof, exact acceptance after proof, and a single next start at the accepted SHA. Qualify delegated dispatch and terminal/release recovery only when those effects have a separately admitted owner.
4. Record the operator's observations of direct edit/check/commit, blocked versus accepted state, and interrupted continuation separately from installed checks. Do not infer human acceptance or integration from any source or installed machine result.
