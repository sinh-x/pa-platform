# Ordinary ticket administration in PPA

**Scope:** PAP-374 source behavior. Check the installed version and the tool actually registered in a session before relying on it. This contract doesn't install tools or change Pi host policy, the REST perimeter, OPA, selected document tools, or protected source, branch, publication, queue and launch operations.

## Ticket fields and status

- Prefer native `pa_ticket` for routine work. Use `inspect(project,id)` for the current version. `update` changes only supplied administrative fields; fields and status use separate actions. `set-status` takes the inspected whole-ticket `expectedVersion` and a stable `requestId`. Use `status: "cancelled"` for a soft cancellation. `archive` and `unarchive` change the archive tag; `move` takes `destinationProject` and returns the new ID. These actions take the inspected version. A move cannot orphan a protected record.
- `ppa ticket-status --request` keeps the `pa-ticket-status/v1` grammar and output: `inspect` takes `project` and `ticket`; `set` also takes `requestId`, `expectedVersion` and `status`. Ordinary ticket actions don't depend on a document profile, association with a launch ticket, or another deployment finishing. Host tool registration and policy still apply. A local legacy `ppa ticket update` scalar edit uses the latest snapshot under its mutex; it is not compare-and-swap (CAS). Mixed legacy ref/Git commands aren't part of the ordinary scalar contract.
- `pa_ticket` uses verified public role attribution when available, otherwise `unknown`. Local CLI records `local` outside a deployment or `unknown` when it cannot verify who is calling. Legacy author/actor flags do not supply verified identity for ordinary writes. Attribution does not decide whether an ordinary edit may proceed.
- If a version is stale, inspect the current ticket and reconsider the edit. If a durable create/status request loses its reply, preserve the original action, request ID, version and input; use its original route and, for retained deployment-scoped intents, original context. Don't issue a new intent to bypass an unresolved one. Field updates and comments have no replay intent; inspect before taking further action.

## Ordinary links

Use `pa_ticket` with `action: "document"` and a `request` string containing one `pa-ticket-reference/v1` JSON object, or pass the same JSON string to `ppa ticket document --request`. For example, to inspect links for a hypothetical ticket:

```sh
ppa ticket document --request '{"schemaVersion":"pa-ticket-reference/v1","action":"list","project":"example","ticket":"EX-001"}'
```

All requests name the exact registered `project` and canonical `ticket`.

| Action | Additional fields | Result |
| --- | --- | --- |
| `list` | For a later page, `offset` from `nextOffset` and the preceding `version` as `expectedVersion` | Ordinary links and their `referenceSha256`; this is not artifact readback |
| `resolve` | `artifact` | Verifies the exact linked artifact and returns its locator, size and current digest; no artifact content |
| `add-if-missing` | `expectedVersion`, `requestId`, `artifact` | Adds a missing link, or observes a compatible existing link without rewriting its metadata |
| `remove` | `expectedVersion`, `requestId`, `target` | Unlinks the exact ordinary reference, not its file |
| `replace` | `expectedVersion`, `requestId`, `target`, `artifact` | Replaces one exact ordinary reference in place in one ticket write |

An `artifact` contains `producer`, `path` and `kind`. For `report-html`, `path` is under `reports/` and the live reading view keeps its canonical locator as its bytes change. For `analysis-package`, use `plans/<slug>/analysis-package.json` and include `sha256` of the **whole file**, not the inner `contentSha256`. Only valid package content with a matching inner hash and whole-file hash is accepted. The `producer` names the artifact directory; it does not have to be the caller's deployment. A `target` contains the same selector plus `referenceSha256` from the exact `list` entry. Use the returned ticket `version` for the next write.

After adding or replacing a link, resolve the new artifact to verify its current visibility. A reused intent can report `superseded` if the original operation settled but a later edit changed its result. Replaying it never restores an old link. The ordinary interface doesn't change primary or protected typed links, certify an attached package as approved, or edit an artifact file. `executionAdmitted: false` is not a link-write denial; check the actual action and readback. The retained `pa_ticket_report` own-report route is a separate older contract, not a substitute if the exact document action is absent.

## Manual Analyst workflow handoff (for the configuration owner)

Keep workflow sequencing separate from ordinary ticket permission. For an associated ticket, at Stage 5 entry inspect through `pa_ticket`. If the workflow requires `idea → requirement-review` and the ticket is still `idea`, request only that versioned transition and read it back. Stage 8 can request `requirement-review → pending-implementation` only after the operator approves the exact final analysis revision. Reinspect first; if the approval was deferred, superseded or the predecessor is missing, do not issue the Stage 8 transition or skip the earlier stage to repair it. Ordinary status labels are not approval, queue or execution evidence. Document links are separate requests; confirm the exact resulting links independently. These instructions describe adapter behavior for a paired PAPC update; they do not edit or select a PAPC guide.
