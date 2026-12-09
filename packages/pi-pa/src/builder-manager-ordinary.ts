import { join } from "node:path";
import { assertLocalFileSource, checkSourceContent, loadSensitivePatterns, readActiveBulletinsStrict, readArtifactFile, readCanonicalWorkflowArtifact, workflowDigest } from "@pa-platform/pa-core";
import type { ManagerCaller } from "./builder-manager.js";
import type { ManagerPackageInput } from "./builder-manager-phase.js";
import { readBuilderPhasePackage } from "./builder-phase-intake.js";

export function inspectManagerBulletins() {
  try {
    const active = readActiveBulletinsStrict();
    const blockers = active.filter(b => !b.except.includes("builder") && (b.block === "all" || b.block.includes("builder"))).map(b => b.id);
    // Return the IDs even if content cannot be delivered. A projected or
    // truncated body cannot clear a block, and no read marks it resolved.
    const bulletins = active.map(({ id, title, body }) => ({ id,
      title: screenedText(title), body: screenedText(body).slice(0, 4096), blocksBuilder: blockers.includes(id) }));
    return { outcome: blockers.length ? "blocked" as const : "clear" as const, blockers, bulletins };
  } catch { return { outcome: "unavailable" as const }; }
}
export function screenedText(text: string): string {
  return checkSourceContent({ source: { kind: "local-tool-output", tool: "pa_builder_manager" }, content: text }).content;
}
export function readManagerSource(caller: ManagerCaller, path: string) {
  if (path.length > 240 || !/^[A-Za-z0-9_-][A-Za-z0-9_./-]*\.(?:md|txt|json|toml|yaml|yml|[cm]?js|[cm]?ts|tsx|jsx|go|rs|py|nix|css|html)$/i.test(path)
    || path.split("/").some(segment => !segment || segment.startsWith("."))) throw new Error();
  const absolute = join(caller.key.repoRoot, path), patterns = loadSensitivePatterns();
  assertLocalFileSource(absolute, patterns);
  const bytes = readArtifactFile(absolute, 24 * 1024, "ARTIFACT_STALE");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\0")) throw new Error();
  const result = checkSourceContent({ source: { kind: "local-file", path: absolute }, content: text }, patterns);
  caller.owner.assertCurrent(caller.actor, caller.generation);
  return { path, content: result.content, disposition: result.disposition, executionAdmitted: false };
}
export function readManagerDocuments(caller: ManagerCaller, input: ManagerPackageInput, document?: "requirements" | "uat") {
  const selector = { repo: caller.key.repoKey, ticket: caller.key.ticket, runId: input.runId, subjectSha256: input.subjectSha256, decisionId: input.decisionId };
  const pair = readBuilderPhasePackage(selector);
  if (pair.repoRoot !== caller.key.repoRoot) throw new Error();
  const { requirements, uat } = pair;
  let content: string | undefined;
  if (document) {
    const reference = pair[document], bytes = readCanonicalWorkflowArtifact(reference.ref);
    if (workflowDigest(bytes) !== reference.sha256) throw new Error();
    content = screenedText(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  }
  caller.owner.assertCurrent(caller.actor, caller.generation);
  return { ...selector, requirements, uat, executionAdmitted: false,
    ...(content !== undefined ? { document, content: content.slice(0, 24 * 1024), truncated: content.length > 24 * 1024 } : {}) };
}
