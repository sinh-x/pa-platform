import { join } from "node:path";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { requireProof } from "./task-history.js";
import { fileDigest, same, type Declaration, type Effect } from "./agy-assignment.js";
import type { Link } from "./agy-phase.js";

export type Stage = "success" | "partial" | "failed";
export type Outcome = Stage | "crashed";
export interface Job extends Link {
  root: string;
  mode: "print" | "interactive";
}
export interface Delivery {
  job: Job;
  turn: number;
  digest: string;
}
export interface Readbacks {
  delivery?: Delivery;
  // The owner reads current state and the original operation independently.
  effects: ReadonlyMap<string, { state: Pick<Effect, "owner" | "kind" | "target" | "expected">;
    artifact?: { producer: string; root: string; path: string; reference: string };
    receipt?: { job: Job; effect: Effect } }>;
  phase(): string | undefined;
  responses: ReadonlyMap<string, { job: Job; turn: number; question: string }>;
}

// Normalized authenticated records, not a parser for unqualified native
// transcripts. A complete prefix without a final record is still pending.
function stream(job: Job, bytes: Buffer, owner: Readbacks) {
  requireProof(bytes.length <= 1024 * 1024 && (!bytes.length || bytes.at(-1) === 10));
  let turn = 0, tools = 0, sequence = 0, final = false, offset = 0;
  const pending = new Map<string, number>();
  while (offset < bytes.length) {
    const end = bytes.indexOf(10, offset);
    requireProof(++sequence <= 4096 && end > offset);
    const row = parseReviewEvidenceJson(bytes.subarray(offset, end), "agy", 8192) as {
      job: Job; turn: number; sequence: number; event: string; question?: string };
    offset = end + 1;
    const { event, question } = row;
    // Strict JSON records have a null prototype. Compare every own field.
    same({ ...row.job }, job);
    requireProof(row.sequence === sequence && Object.keys(row).length === (event === "question" ? 5 : 4));
    if (event === "begin") {
      requireProof(row.turn === turn + 1 && (!turn || job.mode === "interactive" && tools === 0));
      turn++;
      final = false;
      continue;
    }
    requireProof(turn > 0 && row.turn === turn && !final);
    switch (event) {
      case "open": tools++; break;
      case "close": requireProof(tools > 0); tools--; break;
      case "question":
        requireProof(typeof question === "string" && /^[\w.-]{1,100}$/.test(question) && !pending.has(question));
        pending.set(question, turn);
        break;
      case "idle": requireProof(job.mode === "interactive"); final = !tools; break;
      case "result": requireProof(job.mode === "print"); final = !tools; break;
      case "progress": case "optional-refusal": break;
      case "required-refusal": case "error": throw Error();
      default: throw Error();
    }
  }
  for (const [question, asked] of pending) {
    const response = owner.responses.get(question);
    if (response) {
      same(response, { job, turn: asked, question });
      pending.delete(question);
    }
  }
  return { final, turn, pending: [...pending.keys()] };
}

export function proveEffects(job: Job, declaration: Declaration, owner: Readbacks, turn: number) {
  if (declaration.kind === "undeclared") return false;
  if (declaration.kind === "answer") {
    const delivered = owner.delivery;
    if (!delivered) return false;
    same(delivered, { job, turn, digest: declaration.digest });
    return true;
  }
  let complete = true;
  for (const effect of declaration.effects) {
    const { id, kind, owner: source, target, expected, operation } = effect;
    if (kind === "phase") {
      if (!owner.phase()) complete = false;
      continue;
    }
    const proof = owner.effects.get(id);
    if (!proof) { complete = false; continue; }
    same(proof.state, { owner: source, kind, target, expected });
    if (kind === "file") same(fileDigest(target), expected);
    if (kind === "report") {
      const artifact = proof.artifact;
      if (!artifact) { complete = false; continue; }
      requireProof(artifact.producer === job.child && artifact.path === target &&
        target.startsWith("reports/") && !target.split("/").includes("..") &&
        artifact.reference === job.child + "/" + target);
      same(fileDigest(join(artifact.root, target)), expected);
    }
    if (proof.receipt) same(proof.receipt, { job, effect });
    else if (operation === "change") complete = false;
  }
  return complete;
}

export interface FinalProof {
  job: Job;
  exit: "clean" | "signal" | "error" | "abandoned";
  bytes: Buffer;
}

export function classify(job: Job, declaration: Declaration, stage: Stage | undefined,
  proof: FinalProof, owner: Readbacks): { outcome: Outcome; questions: string[] } {
  try {
    same(proof.job, job);
    if (proof.exit !== "clean") {
      requireProof(["signal", "error", "abandoned"].includes(proof.exit));
      return { outcome: "crashed", questions: [] };
    }
    const { final, turn, pending } = stream(job, proof.bytes, owner);
    const complete = (final || declaration.kind !== "answer") && proveEffects(job, declaration, owner, turn);
    const outcome = stage === "failed" ? "failed"
      : stage === "success" && final && complete && !pending.length ? "success" : "partial";
    return { outcome, questions: pending };
  } catch {
    return { outcome: "failed", questions: [] };
  }
}
