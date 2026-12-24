import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readArtifactFile } from "../../artifacts/manifest.js";
import { readActiveBulletinsStrict } from "../../bulletins/store.js";
import { associateDeploymentTicket, getDeploymentEvents, queryDeploymentStatus } from "../../registry/index.js";
import { assertLocalFileSource } from "../../source-content-security.js";
import { assertNoSensitiveMatch } from "../../sensitive-patterns.js";
import { ticketAdminService } from "../../tickets/admin-service.js";
import { creationDigest } from "../../tickets/create-intent.js";
import { parseReportAttachment, readReportIntents, reportAttachmentService, reportAuditComplete } from "../../tickets/report-attachment.js";
import { getTicketsDir } from "../../paths.js";
import { statusVersion } from "../../tickets/status-intent.js";
import { resolveTrustedTicketMutationContext, TicketStore } from "../../tickets/store.js";
import { isCanonicalTicketId } from "../../tickets/validate.js";
import { digest, requireProof } from "../task-history.js";
import type { Binding, Payload } from "./channel.js";

export interface Operation {
  binding: Binding;
  ticket: string | null;
  directory: string;
  requestId: string;
  check(): void;
  remember(readback: () => unknown): void;
}

export function operate(input: Payload, op: Operation) {
  const { binding, ticket, requestId, check, remember } = op;
  const { deploymentId, project, team, mode } = binding;
  const actor = team + "/" + mode;
  const identitySha256 = digest(binding);
  check();
  if (input.action === "registry") {
    const row = queryDeploymentStatus(deploymentId)!;
    return { deploymentId, team, mode, status: row.status, startedAt: row.started_at,
      launchTicket: binding.launchTicket, ticket };
  }
  if (input.action === "bulletins") return readActiveBulletinsStrict();
  const store = new TicketStore(undefined, resolveTrustedTicketMutationContext({ deploymentId }, false), false);
  const admin = (request: object) => ticketAdminService(JSON.stringify({ project, ...request }), {
    store, assertCurrent: check, authenticate: () => ({ deploymentId, team, mode, repoKey: project, identitySha256 }),
  });
  function read(id: string) {
    check();
    const row = store.get(id);
    requireProof(row?.project === project && row.id === id);
    return row;
  }
  function verified(readback: () => unknown) {
    remember(readback);
    return readback();
  }
  if (input.action === "create") {
    const result = admin({ action: "create", requestId, fields: { title: input.title } });
    return verified(() => {
      const row = read(String(result.id));
      return { ...result, currentVersion: statusVersion(row), currentStatus: row.status };
    });
  }
  if (input.action === "associate") {
    const id = String(input.ticket);
    requireProof(ticket === null && isCanonicalTicketId(id));
    const reason = "agy-" + requestId;
    const result = store.withWorkflowTransaction(() => {
      requireProof(statusVersion(read(id)) === input.version);
      check();
      return associateDeploymentTicket({ deploymentId, ticketId: id, actor, reason, expectedTicketId: null });
    });
    return verified(() => {
      check();
      const events = getDeploymentEvents(deploymentId).filter(e => e.event === "ticket-associated" &&
        e.ticket_id === id && e.actor === actor && e.reason === reason);
      requireProof(events.length === 1 && result.writeOccurred && queryDeploymentStatus(deploymentId)?.ticket_id === id);
      return { requestId, launchTicket: binding.launchTicket, ticket: id };
    });
  }
  requireProof(ticket && isCanonicalTicketId(ticket));
  read(ticket);
  if (input.action === "ticket") return admin({ action: "inspect", id: ticket });
  if (input.action === "setStatus" || input.action === "comment") {
    const result = store.withWorkflowTransaction(() => {
      requireProof(statusVersion(read(ticket)) === input.version);
      return input.action === "comment"
        ? admin({ action: "comment", id: ticket, content: input.content })
        : admin({ action: "set-status", id: ticket, status: input.status, expectedVersion: input.version, requestId });
    });
    return verified(() => {
      const row = read(ticket);
      if (input.action === "comment") requireProof(row.comments.filter(c => isDeepStrictEqual(c, result.comment)).length === 1);
      else requireProof(result.status === input.status);
      return { ...result, currentVersion: statusVersion(row), currentStatus: row.status };
    });
  }

  const producer = deploymentId;
  const scope = { schemaVersion: "pa-ticket-report/v1", producer, project, ticket };
  const report = (request: object) => reportAttachmentService(JSON.stringify(request), {
    store, authenticate() {
      check();
      return { deploymentId, project, ticket, actor, identitySha256, canAdd: input.action === "attach" };
    },
  });
  if (input.action === "reports") return report({ ...scope, action: "list" });
  const path = String(input.path);
  const resolve = { ...scope, action: "resolve", path };
  parseReportAttachment(JSON.stringify(resolve));
  if (input.action === "resolve") return report(resolve);

  // Resolve requires an existing link. Preflight instead checks the proposed
  // file directly, with the same path grammar and content limits as Add.
  const absolute = join(op.directory, "artifacts", path);
  assertLocalFileSource(absolute);
  const bytes = readArtifactFile(absolute, 8 * 1024 * 1024, "ARTIFACT_STALE");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  requireProof(!text.includes("\0"));
  assertNoSensitiveMatch("content", text);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const version = store.inspectReportSnapshot(ticket, project).version;
  if (input.action === "preflight") return { producer, ticket, path, version, sha256 };
  requireProof(input.action === "attach" && sha256 === input.sha256 && version === input.version);
  const request = { ...scope, action: "add-if-missing", path, expectedVersion: version, requestId };
  const key = creationDigest({ project, ticket, producer, requestId });
  const readback = () => {
    check();
    const intent = readReportIntents(getTicketsDir(), ticket).find(row => row.key === key);
    requireProof(intent && intent.binding === creationDigest({ request, actor }) &&
      reportAuditComplete(ticket, intent, store.readAudit()));
    const result = report(resolve);
    requireProof(result.state === "verified-native" && result.artifact?.sha256 === sha256);
    return { ...result, requestId, duplicate: intent.duplicate };
  };
  // Install the observer before crossing the effect boundary. Even a lost
  // native acknowledgement can only lead to inspection of the original intent.
  remember(readback);
  report(request);
  return readback();
}
