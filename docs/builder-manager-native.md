# Native Pi Builder Manager coordination

> **Unavailable on system Pi.** Current PA builds cannot start the protected
> native Builder Manager or its direct or delegated phases. The required
> private host proof is absent. The launch procedure and qualification
> checklist below describe the legacy host only. System Pi also omits the
> optional selected-host startup records for interactive Rogue-One and
> Builder implement sessions. Existing records retain their original meaning.

PAP-392 adds ticket-scoped coordination and the direct sequential phase lane to PPA. This is a source contract for PAPC-118/PAPC-120 and a qualification checklist, not a rollout or a record of installed acceptance.

## Launch and status

Use the configured `builder/manager` route from the registered canonical checkout on its configured develop branch. The launcher requires the exact project ticket, an operator foreground terminal, and the selected bundled Pi. Background, resume, force, selection-only worktree intent, inherited managed callers and fallback Pi cannot obtain a Manager binding. Do not implement in canonical develop. The native Manager owner provides no canonical source mutation lease. The current foreground launch does load the same ordinary Pi profile as Rogue-One, including trusted peer extensions, normal file/shell tools and MCP where configured. **This is not filesystem isolation:** those tools and extensions have normal account access. Canonical non-write is workflow policy, not a technical restriction on the ordinary profile.

`ppa pi builder-manager status --repo <key> --ticket <ID> [--json]` is read-only. `pa_builder_manager` action `status` reports the current caller's binding inside the admitted session. Status distinguishes `unbound`, `bound-to-caller`, `live-contention`, `proven-stale`, and `unknown`. Status is not authority. A subsequent native launch checks generation and owner lifetime again. PID reuse, unverifiable namespace/boot, unreadable state, and inconsistent records are not a reason to retry with force or delete evidence. One successor may bind only after a comparable positive process-absence observation. This does not settle any phase writer, reservation, or checkout.

### Diagnose the original startup (no model tools required)

`ppa pi builder-manager startup --deployment <d-ID> [--json]` reads the first captured startup facts for that exact Manager or fresh foreground Rogue-One deployment. It does not use current ticket binding to infer an old result. In JSON, `null` and `[]` mean different things: no verified observation versus a verified empty list. `factoryRegistered` records the selected PA factory's registration calls; `sessionRegistered` and `active` are Pi's startup registry and active list, not proof of a successful tool call. No later reload replaces them. For a returned observation, `manager-binding-unverified` comes from the native session check; it does not claim a narrower cause. A startup that never reaches that check (including a rejected launch with no deployment ID) cannot supply a session observation.

The record identifies the immutable PPA/Pi Nix outputs and versions, selected route, native skill arguments, explicit launch omissions and config digest. For Manager this is the normalized selected team/mode definition digest, not an assertion of a clean PAPC commit or a digest of every guide or Pi setting. Rogue-One records the original retained config digest. Launch flags and Pi's effective registry take precedence over intent; compare equivalent project and Pi profiles separately. No private binding, paths, prompts, credentials, document content or arbitrary exception text are exposed by this lookup.

Before this lookup, a later `status` could only say “No active Manager binding was found.” Afterward, an authenticated attempt with Pi's all-tools disable flag and an observed empty list can say “Startup offered no model tools” and name that flag; an early missing observation says “Startup tool exposure could not be verified” instead. Both are different from a verified successful tool operation. The historical d-8e5129 startup remains unverified.

### Ordinary coordination, not phase admission

Before phase work call `pa_bulletin` with `action: list`. The ordinary list and `ppa bulletin list` are not the native strict check. The native Manager phase tool still verifies the active bulletin store itself and does not start or continue a phase effect if the reader is omitted or the store blocks Builder or cannot be verified. Status, original-attempt inspection and native reconciliation of an already retained attempt remain separate.

The selected foreground host composes the same PA modules, Pi settings, profile extensions and resource trust checks as the ordinary Rogue-One route, plus `pa_builder_manager`. No tool-count equality is promised when settings, eligibility or project trust differ. In particular, `pi-minimal-footer`, HerdR, web access and image generation come from the selected Pi profile; PPA does not add its own copy or auto-install them. `/pa-context` displays the fixed launch ticket without reassociating it. Native Manager switches/forks remain guarded, and native Manager actions reauthenticate on every call.

`pa_ticket` and `pa_ticket_report` use their ordinary owners; using them does not grant phase custody. Workflow/decision and report owners still require their independently admitted scope. The existing Rogue-One-only private release JSON tool does not become available merely because the profile is shared. `question` and `todo` remain ordinary interactions, not native approvals.

| `pa_builder_manager` action | Owner and proof | First blocker / next action |
|---|---|---|
| `ticket`, `status` | Associated project ticket's bounded summary; native Manager generation/status, respectively | Unverified identity: operator inspects original startup/status. Neither action proves approved documents. |
| `documents` (`runId`, `subjectSha256`, `decisionId`, optionally `document: requirements` or `uat`) | Typed document owner verifies exact published and queued pair, decision, links and bytes. Return refs/digests, optionally bounded screened text. | Missing/mismatched document or queue: requirements/workflow and ticket owners inspect the original package. This read does not require or confer source privileges. |
| `checkout` (same three selectors) | P0-New checks source/check/commit permissions and an exact approved roster before verifying existing ticket-attributed checkout and accepted start. | Verified pair but no attributed checkout: separately authorized checkout owner. Missing or unsupported roster/source permission: document/decision owner. Neither the tool nor its status CLI supplies either missing effect. |
| `attempt` (`deploymentId`, `requestId`) | P0-Resume reads the original intent, accepted SHA and native custody evidence when available; `reconcile` is the original-attempt owner, not a rerun. | Unverified claim, terminal evidence or accepted start: reconcile with original owners; no new allocation or lane switch. |
| `source-read` (`path`) | Bounded UTF-8 text under canonical root using descriptor-relative acquisition and sensitive-source screening. No hidden, absolute, traversal, symlink or multi-link paths. | If denied, keep the scoped result and inspect the original policy; there is no shell equivalent on this route. |
| `report-create`, `report-read`, `report-edit` | Own private deployment `artifacts/reports/builder-manager-session.html`. Create only if absent; update the file created by this factory by exact SHA-256 and one exact `oldText` match. Readback verifies the bytes. | First read after uncertainty; never retry blindly or use another path. Missing identity or replaced physical destination blocks I/O. After reload the writer is not adopted; readback remains available if the file is still admitted. |

A report can describe a blocked phase with no checkout or writer reservation. It accepts up to 24 KiB of passive HTML: begin with `<!doctype html>` and use plain structural tags without attributes, scripts, links, styles or external resources. Use escaped text. A saved digest is not browser observation, attachment, native publication, a protected phase handback or cumulative Review. Attaching is a separate native operation. If an in-place edit is interrupted its result may be partial; the tool does not promise transactional rollback or protection from other software with the same account's filesystem privileges.

### Ordinary files and Bash

- Ordinary `read`, `write`, `edit` and `bash` use the common Pi/PA tool definitions and settings; the old read-only snapshot, isolated scratch and artifact-only path aliases are not part of this launch. Shared tool guardrails still apply, but they are not a checkout sandbox and do not constrain what trusted extension code can do with the account's access.
- Keep canonical `develop` unchanged. Use native `pa_builder_manager` for assigned phase file operations, commit, check and handback. The operator may use the separate exact `report-*` actions for a bounded own session report; ordinary file writes are not native report evidence.
- `pa_ticket_report` handles attachment separately from file I/O. A successful report attachment does not promote a ticket or settle a phase.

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

## Background delegation

From the foreground Manager, `delegate` takes the same exact package selectors, ordered phase ID, and original request ID as `reserve-direct`. On the selected bundled runtime it hands the one writer slot to a detached supervisor and returns control without waiting for the phase. You can keep talking to the Manager and use `attempt` with the original **Manager** deployment ID and request ID to see the worker deployment ID and durable stage (`not-started`, `dispatching`, `child-bound`, or `exit-observed`). These are recorded transitions, not a live transcript or acceptance. The headless worker receives only `pa_builder_phase`; it cannot use an ambient shell, switch sessions, or request another phase. A source build without the selected host refuses without reserving a slot.

The worker may finish its one phase after Manager exit. The same slot continues blocking edits by the Manager or a replacement. When the worker publishes its original handback and exits successfully, `reconcile` verifies terminal identities, the exact commit and isolated checks, then accepts the candidate and releases the slot. A duplicate request reads the original evidence; it does not start another worker, rerun checks, or redo a commit. Failure or uncertain exit retains the original slot and evidence. Generic resume is not a recovery path. There is no live chat relay to the worker.

These are runtime contracts, not PAPC instruction changes or installed-pair qualification.

## Paired qualification (not performed by documenting it)

Use an isolated operator-approved fixture; record the exact PAP source/build and selected bundled Pi and PAPC commit/digest. Use separately approved documents and a clean, attributed checkout. Verify the following independently of source tests:

1. Eligible foreground launch, status, and a same-session direct phase. Compare canonical HEAD/index/files and registry launch count. Try wrong root, branch, project, ticket and foreground origin. Verify missing, revoked or mismatched inputs block dependent actions while status remains available.
2. Live contention, two contenders at one observed generation after positive stop, original request readback, old-generation denial, no authority from an unknown or corrupt observation, and no side effects from the loser.
3. Interrupt a direct phase before check settlement and again after a verified check. Show the retained writer, blocked restart before proof, exact acceptance after proof, and a single next start at the accepted SHA. For background delegation also exit the Manager mid-phase, prove the replacement remains read-only until worker handback is verified, and show original-attempt readback without a duplicate worker.
4. Record the operator's observations of direct edit/check/commit, blocked versus accepted state, and interrupted continuation separately from installed checks. Do not infer human acceptance or integration from any source or installed machine result.
