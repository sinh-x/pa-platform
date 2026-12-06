import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TicketStore } from "../tickets/store.js";
import { createTicketWorkflowOwners } from "../workflows/ticket-owner.js";
import { digest } from "../workflows/contracts.js";
import { parseWorkflowDefinition } from "../workflows/definition.js";
import type { WorkflowEffectOwner } from "../workflows/service.js";
import { bytes } from "./workflow-fixtures.js";
import { workflowRuntimeFixture } from "./workflow-runtime-fixture.js";

export function ticketOwnerFixture() {
  const f = workflowRuntimeFixture(); const d = f.selection.definitions[0]!.definition;
  d.requiredCapabilities.push("ticket.queue"); d.steps[1]!.transitions.completed = "queue";
  d.steps.push({ id: "queue", order: 3, title: "Advance exact pair", kind: "action", owner: "tickets", dependsOn: [{ stepId: "publish", outcome: "completed" }], when: true,
    inputs: [{ name: "pair", schemaVersion: "pa-publication-pair/v1", source: "output", stepId: "publish", output: "pair" }, { name: "decision", schemaVersion: "pa-decision/v1", source: "output", stepId: "approve", output: "decision" }],
    operation: { id: "ticket.queue", version: "v1" }, authorization: ["ticket.queue.advance"], effects: ["ticket.queue"], outputs: [{ name: "queue", schemaVersion: "pa-ticket-queue-result/v1" }],
    verification: [{ id: "ticket.queue-observed", version: "v1", inputs: ["pair", "decision"] }], transitions: { completed: "completed", failed: "blocked", unknown: "blocked" }, failurePolicy: { strategy: "reconcile", correctionOwner: "tickets" } });
  const raw = bytes(d); parseWorkflowDefinition(raw);
  f.selection = { ...f.selection, definitions: f.selection.definitions.map(selected => ({ ...selected, raw, sha256: digest(raw) })) };
  f.bundle.workflow.sha256 = digest(raw);
  const storeDir = join(f.root, "tickets"); const artifactRoot = join(f.root, "artifacts"); mkdirSync(storeDir); mkdirSync(artifactRoot);
  const store = new TicketStore(storeDir, { team: "requirements", mode: "analyze", privileged: true });
  writeFileSync(join(storeDir, "EX-1.json"), JSON.stringify({ id: "EX-1", project: "example", title: "Synthetic workflow owner fixture", status: "requirement-review", doc_refs: [], comments: [] }));
  const req = join(artifactRoot, f.bundle.requirements.ref.slice("requirements:".length)); const uat = join(artifactRoot, f.bundle.uat.ref.slice("uat:".length));
  mkdirSync(dirname(req), { recursive: true });
  const owners = createTicketWorkflowOwners(f.journal, store, artifactRoot, () => f.host.authenticate());
  for (const [id, owner] of owners) (f.host.owners as Map<string, WorkflowEffectOwner>).set(id, owner);
  const admit = () => f.service.admit(f.selection, bytes(f.bundle));
  return { ...f, store, req, uat, artifactRoot, owners, admit };
}
