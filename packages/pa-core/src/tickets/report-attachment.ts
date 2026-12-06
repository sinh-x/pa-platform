import { realpathSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readArtifactFile } from "../artifacts/manifest.js";
import { getDeployPaths } from "../deploy/paths.js";
import { AdvisoryFiles } from "../operations/files.js";
import { loadReposYaml } from "../repos.js";
import { assertLocalFileSource } from "../source-content-security.js";
import { assertNoSensitiveMatch } from "../sensitive-patterns.js";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { creationDigest } from "./create-intent.js";
import { resolveDocRefPath } from "./doc-ref.js";
import { assertTicketAdminOwner, withTicketRegistryCustody } from "./status-service.js";
import { isCanonicalTicketId } from "./validate.js";
import type { TicketStore } from "./store.js";
import type { AuditEntry, DocRef } from "./types.js";

const schema = "pa-ticket-report/v1";
const byteLimit = 8 * 1024 * 1024;
const sha = /^[a-f0-9]{64}$/;
const deployment = /^d-[a-f0-9]{6}$/;
const requestId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const project = /^[a-z][a-z0-9._-]{0,127}$/;
const actor = /^[a-z][a-z0-9_-]{0,63}\/[a-z][a-z0-9_-]{0,63}$/;
const valid = (v: unknown, re: RegExp): v is string => typeof v === "string" && v === v.trim() && re.test(v);
function reportPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && /^reports\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/){0,5}[A-Za-z0-9][A-Za-z0-9._-]*\.(?:html|md|txt)$/.test(value) && value === value.trim();
}
export type ReportAttachmentCode = "REPORT_INPUT" | "REPORT_DENIED" | "REPORT_UNRESOLVED" | "REPORT_STALE" | "REPORT_CONFLICT" | "REPORT_UNCERTAIN";
const reasons: Record<ReportAttachmentCode, string> = {
  REPORT_INPUT: "The request does not match the exact ordinary-report contract; no effect was attempted.",
  REPORT_DENIED: "The selected operation, producer, ticket association or current custody could not be established. No further effect is permitted.",
  REPORT_UNRESOLVED: "The report or its ticket reference cannot currently be resolved as accessible, safe text. No content was returned.",
  REPORT_STALE: "The complete ticket changed before a missing attachment could be started.",
  REPORT_CONFLICT: "The original request or an existing reference disagrees with the requested attachment. Nothing was replaced.",
  REPORT_UNCERTAIN: "The native owner could not prove the ticket and intent/audit outcome. A partial effect may remain.",
};
export class ReportAttachmentError extends Error {
  constructor(readonly code: ReportAttachmentCode) {
    super(`Ticket report operation has no verified result.\nCondition: Report lookup or attachment is blocked or unsettled.\nSource: Native ticket report owner (${code}).\nReason: ${reasons[code]}\nCorrection: Ask the ticket runtime owner to inspect the same ticket and report. Impact: read-only. Actor: agent or operator. New approval: not required to inspect. Prerequisite: retain the original request ID and version if supplied.\nResume Action: After a proven stale precondition, inspect the ticket before starting a new request. For an uncertain effect, reconcile only the original request under fresh admission; do not substitute a new request or writer.`);
  }
}
export const reportFail = (code: ReportAttachmentCode): never => { throw new ReportAttachmentError(code); };
interface Scope { project: string; ticket: string; producer: string }
export interface ReportAttachmentCaller { deploymentId: string; project: string; ticket: string | null; actor: string; identitySha256: string; canAdd: boolean }
export interface ReportAdd extends Scope { schemaVersion: typeof schema; action: "add-if-missing"; path: string; requestId: string; expectedVersion: string }
type Request = ReportAdd | { schemaVersion: typeof schema; action: "capabilities" } | (Scope & { schemaVersion: typeof schema; action: "list" }) | (Scope & { schemaVersion: typeof schema; action: "resolve"; path: string });
function exact(row: unknown, keys: string[]): row is Record<string, unknown> {
  return !!row && typeof row === "object" && !Array.isArray(row) && Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key));
}
export function parseReportAttachment(raw: string): Request {
  try {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > 4096) return reportFail("REPORT_INPUT");
    const row = parseReviewEvidenceJson(Buffer.from(raw), schema) as Record<string, unknown>;
    const framing = ["schemaVersion", "action"], scope = [...framing, "project", "ticket", "producer"];
    if (row?.schemaVersion !== schema) return reportFail("REPORT_INPUT");
    if (row.action === "capabilities" && exact(row, framing)) return { schemaVersion: schema, action: "capabilities" };
    const keys = row.action === "list" ? scope : row.action === "resolve" ? [...scope, "path"]
      : row.action === "add-if-missing" ? [...scope, "path", "requestId", "expectedVersion"] : [];
    if (!keys.length || !exact(row, keys) || !valid(row.project, project) || !isCanonicalTicketId(row.ticket) || !valid(row.producer, deployment)
      || (row.action !== "list" && !reportPath(row.path))
      || (row.action === "add-if-missing" && (!valid(row.requestId, requestId) || !valid(row.expectedVersion, sha)))) return reportFail("REPORT_INPUT");
    return row as unknown as Request;
  } catch { return reportFail("REPORT_INPUT"); }
}

function artifact(producer: string, path: string) {
  const ref = `deployments/${producer}/artifacts/${path}`;
  try {
    const absolute = join(getDeployPaths(producer).deployDir, "artifacts", path);
    if (resolveDocRefPath(ref) !== absolute) return reportFail("REPORT_UNRESOLVED");
    assertLocalFileSource(absolute);
    const bytes = readArtifactFile(absolute, byteLimit, "ARTIFACT_STALE");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) return reportFail("REPORT_UNRESOLVED");
    assertNoSensitiveMatch("content", text);
    return { ref, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  } catch { return reportFail("REPORT_UNRESOLVED"); }
}

function matchReportRefs(refs: DocRef[], paths: string[]): Map<string, DocRef[]> {
  const targets = new Map(paths.map(path => [resolveDocRefPath(path), path]));
  const found = new Map<string, DocRef[]>();
  if (!targets.size) return found;
  for (const ref of refs) {
    if (!ref || typeof ref.path !== "string") return reportFail("REPORT_UNCERTAIN");
    const candidate = resolveDocRefPath(ref.path);
    if (!candidate.startsWith("/")) continue;
    const matches = new Set<string>();
    const lexical = targets.get(resolve(candidate));
    if (lexical) matches.add(lexical);
    // Even a path that names one target lexically can resolve to another via
    // a legacy symlink. Neither name is safe to adopt as a second reference.
    try {
      const physical = targets.get(realpathSync(candidate));
      if (physical) matches.add(physical);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return reportFail("REPORT_UNCERTAIN");
    }
    for (const path of matches) {
      const owners = found.get(path);
      if (owners) owners.push(ref); else found.set(path, [ref]);
    }
  }
  return found;
}
export function reportRefMatches(refs: DocRef[], path: string): DocRef[] {
  return matchReportRefs(refs, [path]).get(path) ?? [];
}
export function assertOrdinaryReportRef(ref: DocRef, path: string): void {
  if (ref.type !== "attachment" || ref.primary !== false || ref.path !== path) reportFail("REPORT_CONFLICT");
}

export interface ReportIntent { key: string; binding: string; before: string; after: string; ref: DocRef; duplicate: boolean; at: string; actor: string }
export function reportIntentName(ticket: string, key: string): string { return `.ticket-report-${ticket}-${key}.json`; }
export function readReportIntents(dir: string, ticket: string, names = readdirSync(dir)): ReportIntent[] {
  const prefix = `.ticket-report-${ticket}-`, files = names.filter(name => name.startsWith(prefix) && /^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length)));
  if (files.length > 1024) return reportFail("REPORT_UNCERTAIN");
  return files.map(name => {
    const bytes = new AdvisoryFiles(dir, 8192).file(name) as Buffer;
    const row = parseReviewEvidenceJson(bytes, "ticket report intent");
    if (!exact(row, ["key", "binding", "before", "after", "ref", "duplicate", "at", "actor"]) || row.key !== name.slice(prefix.length, -5)
      || !valid(row.binding, sha) || !valid(row.before, sha) || !valid(row.after, sha) || !valid(row.actor, actor)
      || !exact(row.ref, ["type", "path", "primary", "addedAt", "addedBy"]) || row.ref.type !== "attachment" || row.ref.primary !== false
      || typeof row.ref.path !== "string" || !/^deployments\/d-[a-f0-9]{6}\/artifacts\//.test(row.ref.path) || !reportPath(row.ref.path.split("/").slice(3).join("/"))
      || !valid(row.ref.addedBy, actor) || typeof row.duplicate !== "boolean" || row.duplicate !== (row.before === row.after)
      || typeof row.at !== "string" || typeof row.ref.addedAt !== "string" || !Number.isFinite(Date.parse(row.at)) || !Number.isFinite(Date.parse(row.ref.addedAt))
      || !row.duplicate && (row.actor !== row.ref.addedBy || row.at !== row.ref.addedAt)) return reportFail("REPORT_UNCERTAIN");
    return JSON.parse(JSON.stringify(row)) as ReportIntent;
  });
}
export function reportAudit(ticket: string, intent: ReportIntent): AuditEntry {
  return { ticket_id: ticket, action: intent.duplicate ? "updated" : "attached", actor: intent.actor, timestamp: intent.at,
    changes: { reportIntent: [null, intent.key], reportBinding: [null, creationDigest(intent)], doc_ref: [intent.duplicate ? intent.ref : null, intent.ref] } };
}
export function reportAuditComplete(ticket: string, intent: ReportIntent, audit: AuditEntry[]): boolean {
  const matches = audit.filter(row => row.ticket_id === ticket && row.changes?.reportIntent?.[1] === intent.key);
  if (!matches.length) return false;
  if (matches.length !== 1 || creationDigest(matches[0]) !== creationDigest(reportAudit(ticket, intent))) return reportFail("REPORT_UNCERTAIN");
  return true;
}

/** No file/actor/root override. Native adapters provide current authenticated
 * association and effect selection; the ticket store owns all persistence. */
export function reportAttachmentService(raw: string, host: { store: TicketStore; authenticate(): ReportAttachmentCaller }) {
  const request = parseReportAttachment(raw), caller = structuredClone(host.authenticate());
  const check = () => {
    if (!isDeepStrictEqual(caller, host.authenticate()) || !valid(caller.deploymentId, deployment) || !valid(caller.actor, actor) || !valid(caller.identitySha256, sha)) return reportFail("REPORT_DENIED");
    if (request.action !== "capabilities" && (caller.deploymentId !== request.producer || caller.project !== request.project || caller.ticket !== request.ticket
      || !Object.hasOwn(loadReposYaml(), request.project) || request.action === "add-if-missing" && !caller.canAdd)) return reportFail("REPORT_DENIED");
  };
  check();
  if (request.action === "capabilities") return { schemaVersion: schema, actions: ["capabilities", "list", "resolve", ...(caller.canAdd ? ["add-if-missing"] : [])], byteLimit, scope: "own deployment, associated ticket, ordinary reports only", executionAdmitted: false };
  const { ticket, producer, project } = request;
  const current = () => host.store.inspectReportSnapshot(ticket, project);
  const before = current(), { version } = before;
  const visibility = () => host.store.observeReportAttachments(ticket);
  if (request.action === "list") {
    const prefix = `deployments/${producer}/artifacts/`, entries = [];
    const selected = new Set<string>();
    let omitted = 0, conflicts = 0;
    for (const ref of before.doc_refs) {
      if (ref.type !== "attachment" || ref.primary || typeof ref.path !== "string" || !ref.path.startsWith(prefix)) continue;
      const path = ref.path.slice(prefix.length);
      if (selected.has(path)) continue;
      if (!reportPath(path) || selected.size >= 16) { omitted++; continue; }
      selected.add(path);
    }
    const paths = [...selected].map(path => prefix + path), matches = matchReportRefs(before.doc_refs, paths), observed = visibility();
    for (const path of selected) {
      const owners = matches.get(prefix + path);
      if (owners?.length !== 1) { conflicts++; continue; }
      try { entries.push({ path, ...artifact(producer, path), state: observed.some(ref => isDeepStrictEqual(ref, owners[0])) ? "verified-native" : "visible-unproven" }); }
      catch { omitted++; }
    }
    check();
    const latest = current();
    if (latest.version !== version || !isDeepStrictEqual(observed, visibility()) || !isDeepStrictEqual(matches, matchReportRefs(latest.doc_refs, paths))) return reportFail("REPORT_STALE");
    return { action: request.action, ticket, project, producer, version, entries, omitted, conflicts, executionAdmitted: false };
  }
  const read = () => artifact(producer, request.path);
  const observed = read();
  if (request.action === "resolve") {
    const matches = reportRefMatches(before.doc_refs, observed.ref);
    if (matches.length !== 1) return reportFail(matches.length ? "REPORT_CONFLICT" : "REPORT_UNRESOLVED");
    assertOrdinaryReportRef(matches[0]!, observed.ref);
    const evidence = visibility(), verified = evidence.some(ref => isDeepStrictEqual(ref, matches[0]));
    check();
    const latest = current(), resolved = read();
    if (latest.version !== version || !isDeepStrictEqual(evidence, visibility()) || !isDeepStrictEqual(observed, resolved)
      || !isDeepStrictEqual(matches, reportRefMatches(latest.doc_refs, observed.ref))) return reportFail("REPORT_STALE");
    return { action: request.action, ticket, project, producer, version, artifact: resolved, state: verified ? "verified-native" : "visible-unproven", executionAdmitted: false };
  }
  const checkEffect = () => {
    check(); current();
    try { assertTicketAdminOwner(host.store, ticket, { deploymentId: caller.deploymentId, repoKey: project }); }
    catch { return reportFail("REPORT_DENIED"); }
    read();
  };
  return host.store.withWorkflowTransaction(() => withTicketRegistryCustody(() => {
    const result = host.store.addReportWithIntent(request, observed.ref, caller.actor, checkEffect);
    let resolved: ReturnType<typeof read>;
    // Ticket readback succeeded; report visibility may have changed afterward.
    // Don't imply there was no attachment effect by returning a lookup error.
    try { resolved = read(); } catch { return reportFail("REPORT_UNCERTAIN"); }
    return { action: request.action, ticket, project, producer, requestId: request.requestId, ...result, artifact: resolved, executionAdmitted: false };
  }));
}
