# Native ordinary report attachments

Use `pa_ticket_report` to attach a saved report from an authenticated ordinary foreground Pi deployment to its current ticket. If the session has no ticket, the tool cannot attach a report until a native association is established. The ordinary route is not registered for background or Rogue-One deployments. Protected document routes retain their own selection: `ticket.report-read` enables report reads; `ticket.report-add` also requires `ticket.report-read` and remains unavailable in the restricted document profile. OPA is unchanged.

Send one strict JSON `request` string (`schemaVersion: "pa-ticket-report/v1"`). Start with `capabilities` to see the selected actions. If Pi omits the tool, do not substitute the CLI attach command.

| `action` | Required fields besides `schemaVersion` and `action` | Result |
| --- | --- | --- |
| `capabilities` | None | Selected actions and limits, not authority for a particular request |
| `list` | `project`, `ticket`, `producer` | Up to 16 guarded report observations with omission and conflict counts and an exact ticket snapshot `version` |
| `resolve` | Same, plus `path` | One compatible ticket reference and current artifact size/digest; no content |
| `add-if-missing` | Same as `resolve`, plus `requestId`, `expectedVersion` from `list` | One verified, non-primary attachment; preserves existing fields, references and ticket status |

Use the current deployment ID as `producer`, the current associated ticket in the registered project, and an exact artifact-relative path such as `reports/outcome.html`. Only local UTF-8 `.html`, `.md` and `.txt` files under the configured deployment's `artifacts/reports/` are supported. The owner stores the reader-relative locator; refreshing safe report bytes changes the digest, not the reference. This is not controlled publication, primary selection, or UAT.

- `verified-added` and `compatible-existing` both return the same established attachment record. `replay` says whether this was the original request replay. `visible-unproven` is not settled audit/intent evidence.
- `REPORT_DENIED` is a live scope/selection/custody failure. `REPORT_UNRESOLVED` means the selected report/reference cannot be resolved now. `REPORT_STALE` is a failed precondition for missing work, not permission to repeat an uncertain operation.
- A reader-equivalent legacy locator with incompatible ownership or type is a conflict, not a migration. `list` counts conflicting locators instead of advertising them as verified; `resolve` returns `REPORT_CONFLICT`. An existing canonical row without exact native intent/audit proof is not adopted by this route.
- After interruption or `REPORT_UNCERTAIN` (including loss of report visibility after a ticket write), preserve the original request ID, path and version. Under fresh admission, repeating the same request can reconcile only the original operation; if evidence changed incompatibly, ask the native ticket owner to inspect it. Do not use a new ID or the legacy `ppa ticket attach` upsert to hide partial completion.
