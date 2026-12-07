# Approval with a final Analyst HTML report

`pa-review-bundle/v2` lets a selected Pi workflow authorize the exact final Analyst HTML, Requirements, and UAT Plan as one subject. It uses the existing workflow journal, foreground decision capture, and pair publisher. It does not take a decision from the report or from a previous analysis observation. Existing `pa-review-bundle/v1` subjects are still pair-only and cannot be converted in place.

## Opt in on the selected config side

1. Add a distinct selected template entry `review-bundle-v2` (`validation.kind: review-bundle`, with the canonical template source and a typed `bundle` binding). Keep `review-bundle` for v1. Render/validate are unsigned operations. Product source does not select or enable the companion config.
2. In the new workflow definition, replace **all** `bundle` context inputs with `bundleWithReport` of schema `pa-review-bundle/v2`. Mixing the two package schemas in one definition is invalid. Pin the new definition and binding through the existing selection owner. A retained v1 run cannot switch definitions to adopt the new schema.
3. Render the v2 bundle with the same exact project, ticket, scope and artifact fields as v1, plus the required `report` evidence reference:

   ```json
   {
     "schemaVersion": "pa-workflow-evidence-ref/v1",
     "ref": "report-html:deployments/d-abcdef/artifacts/reports/final.html",
     "version": "r001",
     "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
   }
   ```

   The example is a locator shape, not a real artifact. The native host checks the report producer is a registered Pi Analyst deployment on the same canonical repository and ticket. The HTML must remain at its original location; it is read as bounded, sensitivity-checked, inert UTF-8 bytes, not loaded or executed in Pi. The Requirements and UAT exports remain separate documents; the Analyst must preserve trace IDs and record UAT as Not run unless there is independent human evidence. The workflow binds their bytes, not whether the text correctly derives from the report; that is a review judgment. The current retained publisher still requires its existing `requirements/analyze` coordinator.
4. For selected-pair validation, put `reportFile` alongside `requirementsFile` and `uatFile` in each v2 workflow fixture. The bytes are read only from `workflows/fixtures/`. V1 fixture records must not supply `reportFile`.

## Review and effects

The operator reviews the saved artifacts and checks the displayed exact locators and digests before making a new native decision. Pi checks the evidence before and after the dialog. Changing a report or either export requires a new subject and a fresh decision—never amend the displayed hash to pass an old approval.

Publication requires `artifact.publish-pair`. The owner checks the report before any write and before settling the exact pair; it produces one primary Requirements reference and a non-primary UAT reference, not a primary HTML link. Queueing is a separate request requiring `ticket.queue.advance`. Manager rechecks the same report and pair along with the decision, publication, queue and checkout; it does not reconstruct the documents or launch a Builder on that observation. If evidence changed during an uncertain effect, preserve the original intent and ask the native owner to verify it before attempting reconciliation.
