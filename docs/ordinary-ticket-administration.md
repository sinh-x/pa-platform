# Ordinary ticket administration in PPA

**Scope:** PAP-374 and PAP-377 source behavior. Check the installed version and the tool actually registered in a session before relying on it. This contract doesn't install tools or change Pi host policy, the REST perimeter, OPA, selected document tools, or protected source, branch, publication, queue and launch operations.

## Ticket fields and status

- Prefer native `pa_ticket` for routine work. Use `inspect(project,id)` for the current version. If the project key is unknown or does not match, confirm the registered key with the project owner or an authorized ticket lookup; Inspect does not guess or switch projects. `update` changes only supplied administrative fields; fields and status use separate actions. `set-status` takes the inspected whole-ticket `expectedVersion` and a stable `requestId`. Use `status: "cancelled"` for a soft cancellation. `archive` and `unarchive` change the archive tag; `move` takes `destinationProject` and returns the new ID. These actions take the inspected version. A move cannot orphan a protected record.
- `ppa ticket-status --request` keeps the `pa-ticket-status/v1` grammar and output: `inspect` takes `project` and `ticket`; `set` also takes `requestId`, `expectedVersion` and `status`. Ordinary ticket actions don't depend on a document profile, association with a launch ticket, or another deployment finishing. Host tool registration and policy still apply. A local legacy `ppa ticket update` scalar edit uses the latest snapshot under its mutex; it is not compare-and-swap (CAS). Mixed legacy ref/Git commands aren't part of the ordinary scalar contract.
- `pa_ticket` uses verified public role attribution when available, otherwise `unknown`. Local CLI records `local` outside a deployment or `unknown` when it cannot verify who is calling. Legacy author/actor flags do not supply verified identity for ordinary writes. Attribution does not decide whether an ordinary edit may proceed.
- If a version is stale, inspect the current ticket and reconsider the edit. If a durable create/status request loses its reply, preserve the original action, request ID, version and input; use its original route and, for retained deployment-scoped intents, original context. Don't issue a new intent to bypass an unresolved one. Field updates and comments have no replay intent; inspect before taking further action.

## Ordinary links

Use native `pa_ticket` with `action: "document"` and a `request` string containing one `pa-ticket-reference/v1` JSON object. The local `ppa ticket document --request` route supports List, Resolve, Remove and Replace, but cannot authenticate Preflight or Add (including the retained spelling). Do not switch to a different writer if the native route is unavailable. For example, to list links for a hypothetical ticket:

```sh
ppa ticket document --request '{"schemaVersion":"pa-ticket-reference/v1","action":"list","project":"example","ticket":"EX-001"}'
```

All requests name the exact registered `project` and canonical `ticket`.

| Action | Additional fields | Result |
| --- | --- | --- |
| `list` | For a later page, `offset` from `nextOffset` and the preceding `version` as `expectedVersion` | Ordinary links and their `referenceSha256`; this is not artifact readback |
| `preflight` (native Pi) | `proposedAction: "add"`, `artifact` | Checks one saved source for Add and returns its locator, size, digest, ticket version and `not-linked` or `compatible-existing`; a conflict is an error |
| `add` (native Pi) | `expectedVersion`, `requestId`, `artifact` | Adds one non-primary link (`verified-changed`) or reuses an exact compatible link (`compatible-existing`) without restamping it |
| `resolve` | `artifact` | Verifies the exact existing link and returns its locator, size and current digest; distinguishes an absent link, conflicting links and an unverified linked file |
| `remove` | `expectedVersion`, `requestId`, `target` | Unlinks the exact ordinary reference, not its file |
| `replace` | `expectedVersion`, `requestId`, `target`, `artifact` | Replaces one exact ordinary reference in place in one ticket write |

An `artifact` contains `producer`, `path` and `kind`. For `report-html`, `path` is under `reports/` and the live reading view keeps its canonical locator as its bytes change. For `analysis-package`, use `plans/<slug>/analysis-package.json` and include `sha256` of the **whole file**, not the inner `contentSha256`. Only valid package content with a matching inner hash and whole-file hash is accepted. A `target` contains the same selector plus `referenceSha256` from the exact `list` entry. Artifact bodies are never returned by these actions.

**For new links: Preflight → Add → Resolve.** For example, the native `document` request string for checking a saved report is:

```json
{"schemaVersion":"pa-ticket-reference/v1","action":"preflight","project":"example","ticket":"EX-001","proposedAction":"add","artifact":{"kind":"report-html","producer":"d-012345","path":"reports/reading.html"}}
```

1. Use authenticated ordinary foreground Pi with native `pa_ticket` admitted by the host. You can name any exact registered ticket without switching your current association. This adapter proves custody of its own deployment's saved artifacts only; a producer ID or a readable foreign file is not a grant. Selected document and other restricted routes retain their own boundaries.
2. Pin the ordered selectors and preflight **each** file, including any mixed HTML/package batch, before the first write. Continue only if all observations are successful and show the same ticket version. Preflight doesn't require a link, change any files or ticket records, settle pending effects, reserve the snapshot, or authorize Add. It reports HTML's current digest, not an immutable content pin.
3. Add each item with the current version and a distinct stable request ID. Use the returned version for the next write. Add independently rechecks session and producer scope, source, version and retained ticket integrity. Use Resolve after each Add or reuse to verify the current link; an absent-link result is not a source preflight failure. The batch isn't atomic: stop at the first unverified item and keep previously verified results.
4. After a proven stale result, inspect the current ticket and reassess remaining items. After an uncertain result, preserve the same action, version, request ID and input and reconcile only that original intent through current admission. `add-if-missing` is retained for compatibility under the same rules; never switch spellings on replay. A replay can report `superseded` if a later edit changed the original result; it never restores an old link.

Ordinary Add does not change primary or protected typed links, status, association or artifact bytes and does not certify a package as approved. `executionAdmitted: false` is not a link-write denial; check the actual action and readback. The retained `pa_ticket_report` own-report route is a separate contract, not fallback authority for a missing document action.

## Manual Analyst workflow handoff (for the configuration owner)

Keep workflow sequencing separate from ordinary ticket permission. For an associated ticket, at Stage 5 entry inspect through `pa_ticket`. If the workflow requires `idea → requirement-review` and the ticket is still `idea`, request only that versioned transition and read it back. Stage 8 can request `requirement-review → pending-implementation` only after the operator approves the exact final analysis revision. Reinspect first; if the approval was deferred, superseded or the predecessor is missing, do not issue the Stage 8 transition or skip the earlier stage to repair it. Ordinary status labels are not approval, queue or execution evidence. Document links are separate requests. Use the ordered Preflight → Add → Resolve procedure above only on a paired, qualified native route; if scope or availability cannot be proved, preserve the saved artifacts and report the first blocked action. Carry forward the original intent and confirmed earlier items, not a retry or substitute writer. These instructions describe adapter behavior for a paired PAPC update; they do not edit or select a PAPC guide.
