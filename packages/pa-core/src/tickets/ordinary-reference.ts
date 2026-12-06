import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { readArtifactFile } from "../artifacts/manifest.js";
import { getDeployPaths } from "../deploy/paths.js";
import { AdvisoryFiles } from "../operations/files.js";
import { loadReposYaml } from "../repos.js";
import { assertLocalFileSource } from "../source-content-security.js";
import { assertNoSensitiveMatch } from "../sensitive-patterns.js";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { creationDigest } from "./create-intent.js";
import { resolveDocRefPath } from "./doc-ref.js";
import { reportRefMatches } from "./report-attachment.js";
import { isCanonicalTicketId } from "./validate.js";
import type { TicketStore } from "./store.js";
import type { AuditEntry, DocRef } from "./types.js";

const schema = "pa-ticket-reference/v1";
const byteLimit = 8 * 1024 * 1024;
const sha = /^[a-f0-9]{64}$/;
const producerId = /^d-[a-f0-9]{6}$/;
const projectKey = /^[a-z][a-z0-9._-]{0,127}$/;
const requestId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const actorLabel = /^(?:local|unknown|[a-z][a-z0-9_-]{0,63}\/[a-z][a-z0-9_-]{0,63})$/;
const reportPath = /^reports\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/){0,5}[A-Za-z0-9][A-Za-z0-9._-]*\.html$/;
const packagePath = /^plans\/[A-Za-z0-9][A-Za-z0-9._-]*\/analysis-package\.json$/;
const text = (v: unknown, re: RegExp): v is string => typeof v === "string" && v === v.trim() && re.test(v);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: unknown, keys: string[]): v is Record<string, unknown> => object(v) && Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v, key));

export type OrdinaryReferenceCode = "REFERENCE_INPUT" | "REFERENCE_DENIED" | "REFERENCE_UNRESOLVED" | "REFERENCE_STALE" | "REFERENCE_CONFLICT" | "REFERENCE_UNCERTAIN";
const readFailures = {
  "link-absent": ["Resolve found no matching ticket link.", "Resolve checks existing links only; the source file was not checked.", "Use native read-only Preflight on an admitted Pi route for the proposed Add.", "Use Resolve again only after the exact link is present."],
  "link-conflict": ["Ticket link check stopped: existing references conflict.", "The locator matches a protected, ambiguous or incompatible reference. No artifact was verified.", "Inspect the ticket's references without changing them.", "Continue only after the exact link and intended selector are reconciled. Do not overwrite a conflicting link."],
  "linked-artifact-unverified": ["Resolve found the link but could not verify its artifact.", "The linked file did not pass the safe source checks. No artifact metadata was returned.", "Ask the producer to verify the saved file for the exact link.", "Repeat Resolve only after confirming the linked source is available and matches its selector."],
  "report-digest-mismatch": ["Resolve could not verify the original report.", "The linked report's current bytes do not match the supplied handback digest. No artifact metadata was returned.", "Ask the report producer to verify the original handback and saved report.", "Use the original digest to verify the original handback. Do not substitute a newer digest for it."],
  "preflight-artifact-unverified": ["Preflight could not verify the artifact.", "The requested file did not pass the safe source checks. No artifact metadata was returned.", "Ask the producer to check the saved file and, for packages, its whole-file digest.", "Repeat Preflight with the confirmed selector before starting any batch writes."],
  "snapshot-changed": ["Ticket link check did not return a result: the ticket changed.", "The check no longer describes one ticket version.", "Inspect the current ticket version and compare the intended selectors.", "Repeat the read for the confirmed version; use only observations from that same version together."],
  "read-unverified": ["Ticket link check did not return a verified result.", "The ticket snapshot or reference state could not be verified. This check made no attachment change.", "Ask the ticket owner to inspect the same project, ticket and locator.", "Repeat the read after the owner verifies the relevant ticket state."],
} as const;
type ReadFailure = keyof typeof readFailures;
export class OrdinaryReferenceError extends Error {
  constructor(readonly code: OrdinaryReferenceCode, readonly causeKind?: ReadFailure) {
    const [headline, reason, action, resume] = causeKind ? readFailures[causeKind] : {
      REFERENCE_INPUT: ["Ticket reference request not accepted.", "The registered ticket, ordinary artifact selector or requested operation is invalid.", "Check the target and select an ordinary report or analysis package.", "Submit a corrected request after confirming the exact target and available operation."],
      REFERENCE_DENIED: ["Attachment check or Add not started: producer scope was not verified.", "This route did not establish a current authenticated session with access to the selected producer's artifact for Add. No file metadata was returned.", "Ask the runtime owner which authenticated native route and producer scope are available.", "Continue only on a route that proves the required scope. An Add request checks admission again."],
      REFERENCE_UNRESOLVED: ["Ticket reference could not be resolved.", "The exact link or safe artifact bytes could not be verified. No artifact content was returned.", "Inspect the current ticket links and ask the artifact producer to verify the named file if needed.", "Repeat the lookup only after confirming the exact link and artifact. For a write, recheck the ticket version too."],
      REFERENCE_STALE: ["Ticket reference edit not started: the ticket changed.", "The ticket no longer matches the supplied snapshot version.", "Inspect the current links and compare them with the intended edit.", "If the edit is still needed, use a new request with the inspected version. The write checks it again."],
      REFERENCE_CONFLICT: ["Ticket reference edit not started: the links or request conflict.", "The target is protected, duplicated or not the exact expected link, or the request ID is bound to different input.", "Inspect the current links and original request without changing them.", "Continue only after confirming the correct ordinary link or original input. Do not replace a protected or uncertain effect."],
      REFERENCE_UNCERTAIN: ["Ticket reference outcome is unverified.", "The ticket, retained operation or audit could not establish a settled result. A partial effect is possible.", "Ask the ticket owner to inspect the same links and retained request.", "Reconcile only the original effect before continuing. Preserve its ID and version; do not substitute a new request."],
    }[code];
    const condition = causeKind === "link-absent" || causeKind === "linked-artifact-unverified" || causeKind === "report-digest-mismatch" ? "Existing-link readback did not return a verified result."
      : causeKind === "preflight-artifact-unverified" ? "The read-only check for a new link did not verify the saved file."
      : code === "REFERENCE_DENIED" ? "The current route blocked this request before any new attachment effect."
      : "The reference operation did not return a verified result.";
    super(`${headline}\nCondition: ${condition}\nSource: Ordinary ticket references (${code}).\nReason: ${reason}\nCorrection: ${action} Impact: read-only. Actor: agent or operator. New approval: not required to ask or inspect. Prerequisite: preserve the exact ticket, artifact locator and original request if supplied.\nResume Action: ${resume}`);
  }
}
export const referenceFail = (code: OrdinaryReferenceCode, causeKind?: ReadFailure): never => { throw new OrdinaryReferenceError(code, causeKind); };

type Locator = { producer: string; path: string };
export type OrdinaryArtifactSelector = Locator & ({ kind: "report-html" } | { kind: "analysis-package"; sha256: string });
export type OrdinaryReferenceTarget = OrdinaryArtifactSelector & { referenceSha256: string };
type Scope = { schemaVersion: typeof schema; project: string; ticket: string };
type Versioned = Scope & { expectedVersion: string; requestId: string };
type OrdinaryReferenceAdd = Versioned & { action: "add" | "add-if-missing"; artifact: OrdinaryArtifactSelector };
type Preflight = Scope & { action: "preflight"; proposedAction: "add"; artifact: OrdinaryArtifactSelector };
export type OrdinaryReferenceMutation = OrdinaryReferenceAdd
  | (Versioned & { action: "remove"; target: OrdinaryReferenceTarget })
  | (Versioned & { action: "replace"; target: OrdinaryReferenceTarget; artifact: OrdinaryArtifactSelector });
type Request = OrdinaryReferenceMutation | Preflight | (Scope & { action: "list"; offset?: number; expectedVersion?: string }) | (Scope & { action: "resolve"; artifact: OrdinaryArtifactSelector; expectedArtifactSha256?: string });

export function isOrdinaryReferenceAdd(request: Request): request is OrdinaryReferenceAdd {
  return request.action === "add" || request.action === "add-if-missing";
}

/** Trusted in-process adapter only. The request supplies neither identity nor
 * a grant. An adapter may attest only producer custody it can prove. */
export type OrdinaryReferenceAuthorizer = (scope: Readonly<{ project: string; ticket: string; artifact: Readonly<OrdinaryArtifactSelector> }>) =>
  { deploymentId: string; producer: string; actor: string; identitySha256: string } | undefined;
export type OrdinaryReferenceOwner = { actor?: string; authorizeAdd?: OrdinaryReferenceAuthorizer; afterPersist?: (stage: "intent" | "ticket" | "audit") => void };

export function ordinaryReferenceAddFence(request: OrdinaryReferenceAdd | Preflight, authorize: OrdinaryReferenceAuthorizer | undefined) {
  const scope = Object.freeze({ project: request.project, ticket: request.ticket, artifact: Object.freeze({ ...request.artifact }) });
  const read = () => {
    try {
      const caller = authorize?.(scope);
      if (caller && text(caller.deploymentId, producerId) && caller.producer === scope.artifact.producer
        && text(caller.actor, actorLabel) && caller.actor.includes("/") && text(caller.identitySha256, sha)
        && Object.hasOwn(loadReposYaml(), scope.project)) return { ...caller };
    } catch { /* No native proof; never disclose the underlying exception. */ }
    return referenceFail("REFERENCE_DENIED");
  };
  const initial = read();
  return { actor: initial.actor, confirm: () => {
    if (!isDeepStrictEqual(initial, read())) referenceFail("REFERENCE_DENIED");
  } };
}

function selector(v: unknown, target: boolean): v is OrdinaryArtifactSelector & { referenceSha256?: string } {
  if (!object(v) || !exact(v, ["producer", "path", "kind", ...(v.kind === "analysis-package" ? ["sha256"] : []), ...(target ? ["referenceSha256"] : [])])
    || !text(v.producer, producerId) || typeof v.path !== "string" || v.path.length > 512 || target && !text(v.referenceSha256, sha)) return false;
  return v.kind === "report-html" ? text(v.path, reportPath) : v.kind === "analysis-package" && text(v.path, packagePath) && text(v.sha256, sha);
}

export function parseOrdinaryReferenceRequest(raw: string): Request {
  try {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > 4096) return referenceFail("REFERENCE_INPUT");
    const row = parseReviewEvidenceJson(Buffer.from(raw), schema);
    if (!object(row) || row.schemaVersion !== schema || !text(row.project, projectKey) || !isCanonicalTicketId(row.ticket)) return referenceFail("REFERENCE_INPUT");
    const scope = ["schemaVersion", "action", "project", "ticket"];
    const mutation = [...scope, "expectedVersion", "requestId"];
    const fields = row.action === "list" ? [...scope, ...(Object.hasOwn(row, "offset") ? ["offset", "expectedVersion"] : [])]
      : row.action === "resolve" ? [...scope, "artifact", ...(Object.hasOwn(row, "expectedArtifactSha256") ? ["expectedArtifactSha256"] : [])]
        : row.action === "preflight" ? [...scope, "proposedAction", "artifact"]
          : row.action === "add" || row.action === "add-if-missing" ? [...mutation, "artifact"]
            : row.action === "remove" ? [...mutation, "target"]
              : row.action === "replace" ? [...mutation, "target", "artifact"] : [];
    if (!fields.length || !exact(row, fields) || row.action === "preflight" && row.proposedAction !== "add"
      || fields.includes("artifact") && !selector(row.artifact, false) || fields.includes("target") && !selector(row.target, true)
      || fields.includes("expectedArtifactSha256") && (!object(row.artifact) || row.artifact.kind !== "report-html" || !text(row.expectedArtifactSha256, sha))
      || fields.includes("expectedVersion") && (!text(row.expectedVersion, sha) || row.action !== "list" && !text(row.requestId, requestId))
      || fields.includes("offset") && (!Number.isSafeInteger(row.offset) || Number(row.offset) < 0)) return referenceFail("REFERENCE_INPUT");
    return JSON.parse(JSON.stringify(row)) as Request;
  } catch { return referenceFail("REFERENCE_INPUT"); }
}

export const ordinaryRefPath = ({ producer, path }: Locator): string => `deployments/${producer}/artifacts/${path}`;

function observeArtifact(artifact: OrdinaryArtifactSelector) {
  try {
    const ref = ordinaryRefPath(artifact), path = join(getDeployPaths(artifact.producer).deployDir, "artifacts", artifact.path);
    if (resolveDocRefPath(ref) !== path) return referenceFail("REFERENCE_UNRESOLVED");
    assertLocalFileSource(path);
    const first = lstatSync(path, { bigint: true });
    const raw = readArtifactFile(path, byteLimit, "ARTIFACT_STALE");
    const last = lstatSync(path, { bigint: true });
    if (first.dev !== last.dev || first.ino !== last.ino || first.mtimeNs !== last.mtimeNs || first.ctimeNs !== last.ctimeNs || last.size !== BigInt(raw.length)) return referenceFail("REFERENCE_UNRESOLVED");
    const body = new TextDecoder("utf-8", { fatal: true }).decode(raw), sha256 = createHash("sha256").update(raw).digest("hex");
    if (body.includes("\0")) return referenceFail("REFERENCE_UNRESOLVED");
    assertNoSensitiveMatch("content", body);
    if (artifact.kind === "analysis-package") {
      if (artifact.sha256 !== sha256) return referenceFail("REFERENCE_UNRESOLVED");
      const doc = parseReviewEvidenceJson(raw, "ordinary analysis package");
      if (!object(doc) || doc.schemaVersion !== "pa-analysis-package/v2" || doc.artifactType !== "analysis-package" || !text(doc.id, requestId)
        || !Number.isSafeInteger(doc.revision) || Number(doc.revision) < 1 || !object(doc.content) || !isCanonicalTicketId(doc.content.ticket)
        || !text(doc.content.repository, projectKey) || doc.contentSha256 !== creationDigest(doc.content)) return referenceFail("REFERENCE_UNRESOLVED");
    } else if (!/^\s*<(?:!doctype\s+html\b|!--|[a-z][a-z\d-]*[\s/>])/i.test(body)) return referenceFail("REFERENCE_UNRESOLVED");
    return { ref, sha256, bytes: raw.length, identity: [first.dev, first.ino, first.ctimeNs, first.mtimeNs].map(String) };
  } catch { return referenceFail("REFERENCE_UNRESOLVED"); }
}

function descriptor(ref: DocRef): OrdinaryArtifactSelector | undefined {
  if (ref.type !== "attachment" || ref.primary !== false || typeof ref.addedAt !== "string" || !Number.isFinite(Date.parse(ref.addedAt)) || typeof ref.addedBy !== "string") return;
  const path = /^deployments\/(d-[a-f0-9]{6})\/artifacts\/(.+)$/.exec(ref.path);
  if (!path) return;
  const locator = { producer: path[1]!, path: path[2]! }, metadata = ref.ordinaryArtifact;
  if (metadata === undefined && text(locator.path, reportPath) && locator.path.length <= 512) return { ...locator, kind: "report-html" };
  if (exact(metadata, ["sha256"]) && text(metadata.sha256, sha) && text(locator.path, packagePath) && locator.path.length <= 512) return { ...locator, kind: "analysis-package", sha256: metadata.sha256 };
}

export function projectOrdinaryRef(ref: DocRef) {
  const at = Date.parse(ref.addedAt);
  return { type: "attachment", primary: false, path: ref.path, ...(Number.isFinite(at) ? { addedAt: new Date(at).toISOString() } : {}),
    ...(text(ref.addedBy, actorLabel) ? { addedBy: ref.addedBy } : {}), ...(ref.ordinaryArtifact ? { ordinaryArtifact: ref.ordinaryArtifact } : {}) };
}

function one(refs: DocRef[], artifact: OrdinaryArtifactSelector): DocRef | undefined {
  const path = ordinaryRefPath(artifact);
  const matches = reportRefMatches(refs, path);
  if (matches.length > 1 || matches[0] && !isDeepStrictEqual(descriptor(matches[0]), artifact)) return referenceFail("REFERENCE_CONFLICT");
  return matches[0];
}

export function checkOrdinaryReferenceSource(artifact: OrdinaryArtifactSelector) {
  const first = observeArtifact(artifact);
  return { sha256: first.sha256, confirm: () => { if (!isDeepStrictEqual(first, observeArtifact(artifact))) referenceFail("REFERENCE_UNRESOLVED"); } };
}

type Change = { index: number; oldRef: DocRef | null; newRef: DocRef | null };
export function planOrdinaryReference(request: OrdinaryReferenceMutation, refs: DocRef[], at: string, actor: string): Change {
  const target = "target" in request && request.target;
  let old: DocRef | undefined;
  if (target) {
    // The fingerprint of the actual row, not merely its locator, fixes what can be removed or replaced.
    const { referenceSha256, ...artifact } = target;
    old = one(refs, artifact);
    if (!old || creationDigest(old) !== referenceSha256) return referenceFail("REFERENCE_CONFLICT");
  }
  if (request.action === "remove") return { index: refs.indexOf(old!), oldRef: old!, newRef: null };
  const existing = one(refs, request.artifact);
  if (existing) {
    if (!isOrdinaryReferenceAdd(request)) return referenceFail("REFERENCE_CONFLICT");
    return { index: refs.indexOf(existing), oldRef: existing, newRef: existing };
  }
  const artifact = request.artifact;
  return { index: old ? refs.indexOf(old) : refs.length, oldRef: old ?? null,
    newRef: { path: ordinaryRefPath(artifact), type: "attachment", primary: false, addedAt: at, addedBy: actor,
      ...(artifact.kind === "analysis-package" ? { ordinaryArtifact: { sha256: artifact.sha256 } } : {}) } };
}

export interface OrdinaryReferenceIntent extends Change {
  key: string; binding: string; before: string; after: string; at: string; actor: string; sourceSha256: string | null;
}
export function ordinaryReferenceIntentName(ticket: string, key: string): string { return `.ticket-reference-${ticket}-${key}.json`; }
export function readOrdinaryReferenceIntents(dir: string, names: string[], ticket: string): OrdinaryReferenceIntent[] {
  const prefix = `.ticket-reference-${ticket}-`, matches = names.filter(name => name.startsWith(prefix) && /^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length)));
  if (matches.length > 1024) return referenceFail("REFERENCE_UNCERTAIN");
  const files = new AdvisoryFiles(dir, 8192);
  return matches.map(name => {
    try {
      const row = JSON.parse(JSON.stringify(parseReviewEvidenceJson(files.file(name) as Buffer, "ticket reference intent")));
      const validRef = (ref: unknown): ref is DocRef => object(ref) && typeof ref.path === "string" && typeof ref.addedBy === "string" && typeof ref.addedAt === "string"
        && Number.isFinite(Date.parse(ref.addedAt)) && !!descriptor(ref as unknown as DocRef);
      if (!exact(row, ["key", "binding", "before", "after", "at", "actor", "index", "oldRef", "newRef", "sourceSha256"]) || row.key !== name.slice(prefix.length, -5)
        || !text(row.binding, sha) || !text(row.before, sha) || !text(row.after, sha) || !text(row.actor, actorLabel) || typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at))
        || !Number.isSafeInteger(row.index) || Number(row.index) < 0 || row.oldRef !== null && !validRef(row.oldRef) || row.newRef !== null && !validRef(row.newRef)
        || (row.newRef === null ? row.sourceSha256 !== null : !text(row.sourceSha256, sha))
        || row.oldRef === null && row.newRef === null || (row.before === row.after) !== isDeepStrictEqual(row.oldRef, row.newRef)
        || row.newRef && row.before !== row.after && ((row.newRef as DocRef).addedBy !== row.actor || (row.newRef as DocRef).addedAt !== row.at)) return referenceFail("REFERENCE_UNCERTAIN");
      return row as unknown as OrdinaryReferenceIntent;
    } catch { return referenceFail("REFERENCE_UNCERTAIN"); }
  });
}

export function ordinaryReferenceCandidate(raw: Record<string, unknown>, intent: OrdinaryReferenceIntent) {
  const refs = [...(raw.doc_refs as DocRef[] ?? [])];
  if (intent.oldRef ? !isDeepStrictEqual(refs[intent.index], intent.oldRef) : intent.index !== refs.length) return referenceFail("REFERENCE_UNCERTAIN");
  if (intent.before === intent.after) return raw;
  refs.splice(intent.index, intent.oldRef ? 1 : 0, ...(intent.newRef ? [intent.newRef] : []));
  return { ...raw, doc_refs: refs, updatedAt: intent.at };
}

export function ordinaryReferenceAudit(ticket: string, intent: OrdinaryReferenceIntent): AuditEntry {
  return { ticket_id: ticket, action: !intent.oldRef ? "attached" : !intent.newRef ? "doc_ref_removed" : "updated", actor: intent.actor,
    timestamp: intent.at, changes: { referenceIntent: [null, intent.key], referenceBinding: [null, creationDigest(intent)], doc_ref: [intent.oldRef, intent.newRef] } };
}

export function ordinaryReferenceAuditComplete(ticket: string, intent: OrdinaryReferenceIntent, audits: AuditEntry[]): boolean {
  const matching = audits.filter(row => row.ticket_id === ticket && row.changes?.referenceIntent?.[1] === intent.key);
  if (!matching.length) return false;
  if (matching.length !== 1 || creationDigest(matching[0]) !== creationDigest(ordinaryReferenceAudit(ticket, intent))) return referenceFail("REFERENCE_UNCERTAIN");
  return true;
}

/** Ordinary ticket metadata only; neither reads back artifact content nor changes its bytes. */
export function ordinaryReferenceService(raw: string, store: TicketStore, owner: OrdinaryReferenceOwner = {}): unknown {
  const request = parseOrdinaryReferenceRequest(raw);
  const header = { schemaVersion: schema, action: request.action, ticket: request.ticket, project: request.project, executionAdmitted: false };
  const readOnly = request.action === "list" || request.action === "resolve" || request.action === "preflight";
  try {
    if (!Object.hasOwn(loadReposYaml(), request.project) || !text(owner.actor ?? "unknown", actorLabel)) return referenceFail("REFERENCE_INPUT");
    if (!readOnly) return { ...header, ...store.applyOrdinaryReference(request, owner) };
    const scope = request.action === "preflight" ? ordinaryReferenceAddFence(request, owner.authorizeAdd) : undefined;
    const read = () => store.inspectOrdinaryReferences(request.ticket, request.project);
    const { version, refs } = read();
    if (request.action === "list") {
      if (request.expectedVersion !== undefined && request.expectedVersion !== version) return referenceFail("REFERENCE_STALE");
      const offset = request.offset ?? 0, entries = refs.flatMap(ref => {
        const artifact = descriptor(ref);
        return artifact ? [{ artifact, referenceSha256: creationDigest(ref), attachment: projectOrdinaryRef(ref) }] : [];
      });
      const next = offset + 16 < entries.length ? offset + 16 : null;
      return { ...header, version, entries: entries.slice(offset, offset + 16), nextOffset: next, effect: "read-only" };
    }
    const ref = (() => {
      try { return one(refs, request.artifact); }
      catch (error) {
        if (error instanceof OrdinaryReferenceError && error.code === "REFERENCE_CONFLICT") return referenceFail("REFERENCE_CONFLICT", "link-conflict");
        throw error;
      }
    })();
    if (request.action === "resolve" && !ref) return referenceFail("REFERENCE_UNRESOLVED", "link-absent");
    const { identity: _identity, ...artifact } = (() => {
      try { return observeArtifact(request.artifact); }
      catch { return referenceFail("REFERENCE_UNRESOLVED", request.action === "resolve" ? "linked-artifact-unverified" : "preflight-artifact-unverified"); }
    })();
    if (read().version !== version) return referenceFail("REFERENCE_STALE", "snapshot-changed");
    if (request.action === "resolve" && request.expectedArtifactSha256 !== undefined && request.expectedArtifactSha256 !== artifact.sha256) {
      return referenceFail("REFERENCE_UNRESOLVED", "report-digest-mismatch");
    }
    scope?.confirm();
    const output = { ...header, version, artifact: { ...request.artifact, ...artifact } };
    if (request.action === "preflight") return { ...output, proposedAction: request.proposedAction, state: ref ? "compatible-existing" : "not-linked", effect: "read-only" };
    return { ...output, referenceSha256: creationDigest(ref!), attachment: projectOrdinaryRef(ref!), effect: "read-only" };
  } catch (error) {
    if (error instanceof OrdinaryReferenceError && (!readOnly || error.code !== "REFERENCE_UNCERTAIN")) throw error;
    return referenceFail("REFERENCE_UNCERTAIN", readOnly ? "read-unverified" : undefined);
  }
}
