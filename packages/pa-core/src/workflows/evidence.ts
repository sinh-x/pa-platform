import { parseReviewMatrixPlan } from "../validation/review-contract.js";
import { join } from "node:path";
import { readArtifactFile } from "../artifacts/manifest.js";
import { getAiUsageDir } from "../paths.js";
import { findSensitiveMatch } from "../sensitive-patterns.js";
import { assertLocalFileSource } from "../source-content-security.js";
import { digest, JsonWorkflowError, MAX_WORKFLOW_BYTES, reject, workflowReportPath, type EvidenceRef, type ReviewBundle } from "./contracts.js";
import { reviewReportDiagnostic } from "./presentation.js";

export function readCanonicalWorkflowReport(ref: string, artifactRoot = getAiUsageDir()): Uint8Array {
  const path = join(artifactRoot, workflowReportPath(ref));
  assertLocalFileSource(path);
  return readArtifactFile(path, MAX_WORKFLOW_BYTES, "ARTIFACT_STALE");
}

/** Verify bytes as an inert source, not sanitized renderable HTML or proof of authorship. */
export function readWorkflowReport(subject: ReviewBundle, read: (ref: EvidenceRef) => Uint8Array | null): Uint8Array | undefined {
  if (!subject.report) return undefined;
  try {
    const raw = read(subject.report);
    if (!raw || raw.byteLength > MAX_WORKFLOW_BYTES || digest(raw) !== subject.report.sha256) reject("WORKFLOW_SOURCE");
    const html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    if (html.startsWith("\uFEFF") || html.includes("\0") || !/^\s*<(?:!doctype\s+html\b|html[\s>])/i.test(html) || findSensitiveMatch("content", html)) reject("WORKFLOW_SOURCE");
    return Uint8Array.from(raw);
  } catch {
    const failure = new JsonWorkflowError("WORKFLOW_SOURCE", "review-report-bytes", "report-owner");
    failure.message = reviewReportDiagnostic();
    throw failure;
  }
}

/** Authenticate artifact bytes and the matrix's RAW SECTION identity, not the whole-document hash.
 * Parsing is observational; no project command or legacy approval reader is invoked. */
export function readWorkflowEvidence(subject: ReviewBundle, read: (ref: EvidenceRef) => Uint8Array | null): Uint8Array[] {
  const report = readWorkflowReport(subject, read);
  try {
    const requirements = read(subject.requirements), uat = read(subject.uat);
    if (!requirements || !uat || requirements.byteLength > MAX_WORKFLOW_BYTES || uat.byteLength > MAX_WORKFLOW_BYTES || digest(requirements) !== subject.requirements.sha256 || digest(uat) !== subject.uat.sha256) reject("WORKFLOW_SOURCE");
    for (const raw of [requirements, uat]) {
      const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
      if (decoded.startsWith("\uFEFF")) reject("WORKFLOW_SOURCE");
    }
    const plan = parseReviewMatrixPlan(requirements, subject.matrix.ref);
    const repo = plan.matrix.repository;
    if (plan.digest !== subject.matrix.sha256 || repo.key !== subject.repository.key || repo.root !== subject.repository.root
      || repo.baseSha !== subject.handoff.baseSha || repo.branch !== subject.handoff.branch
      || !plan.matrix.prerequisites.every(p => p.kind !== "operatorGate" || p.ticket === subject.ticket)
      || subject.scope.checks.some(check => check.matrixSource !== plan.source || check.matrixSha256 !== plan.digest || !plan.matrix.commands.some(command => command.id === check.commandId))) reject("WORKFLOW_SOURCE");
    return [Uint8Array.from(requirements), Uint8Array.from(uat), Uint8Array.from(plan.authorityBytes), ...(report ? [report] : [])];
  } catch { return reject("WORKFLOW_SOURCE"); }
}
