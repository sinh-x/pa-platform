import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseAgyOptions, resultNotice, type AgyOptions } from "./agy-options.js";
import { parseTrackedRunArgs } from "./tracked-run.js";
import { trackedWorktreeTicket } from "./tracked-worktree.js";
import { requireProof } from "./task-history.js";

export type Runtime = "agy" | "pi" | "claudecode" | "codex";
export interface Effect {
  id: string;
  owner: string;
  kind: "file" | "ticket" | "report" | "phase";
  target: string;
  operation: "change" | "ensure";
  before: string | null;
  expected: string;
}
export type Declaration = { kind: "undeclared" } | { kind: "answer"; digest: string }
  | { kind: "pair"; ref: string; effects: [Effect, Effect] };

export interface Assignment {
  intent: string;
  parent: string;
  issuer: Runtime;
  child: Runtime;
  route: "background" | "pane";
  ticket: string;
  version: string;
  project: string;
  phase: string;
  attempt: number;
  obligation: string;
  primary: string;
  checkout: string;
  branch: string;
  start: string;
  brief: string;
  digest: string;
  paths: string[];
  generated: string[];
  checks: string[];
  declaration: Extract<Declaration, { kind: "pair" }>;
}

// Authenticated owner readbacks only. The brief owner resolves the exact
// declaration and file map from approved bytes, never from child input.
export interface Scope {
  assignment: Assignment;
  manager: { id: string; runtime: Runtime; project: string; primary: string; ticket: string;
    team: "builder"; mode: "manager"; status: "running"; process: string };
  accepted: { ticket: string; project: string; version: string; branch: string };
  direction?: { intent: string; parent: string; pane: string; operator: string };
  guide: string;
  adapter: string;
}

export function sha(bytes: string | Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function present(...values: string[]) {
  for (const value of values) requireProof(typeof value === "string" && value.trim() &&
    value.length <= 4096 && !/[\p{C}\u2028\u2029]/u.test(value));
}

export function fileDigest(path: string) {
  const stat = statSync(path);
  requireProof(realpathSync(path) === path && stat.isFile() && stat.size <= 8 * 1024 * 1024);
  return sha(readFileSync(path));
}

export function disclosure(options: AgyOptions, declaration: Declaration) {
  if (declaration.kind === "pair") {
    const { effects, ref } = declaration;
    requireProof(ref && ref === options["result-ref"] && effects.length === 2 && effects[0].id !== effects[1].id);
    for (const e of effects) {
      present(e.id, e.owner, e.target, e.expected);
      requireProof(["ticket", "file", "report", "phase"].includes(e.kind) &&
        ["change", "ensure"].includes(e.operation) && (e.before === null || typeof e.before === "string"));
    }
  } else if (declaration.kind === "answer") requireProof(/^[a-f0-9]{64}$/.test(declaration.digest));
  const notice = resultNotice(options, { verify: () => declaration.kind });
  requireProof(notice);
  return notice;
}

const quote = (word: string) => "'" + word.replace(/['\\]/g, char => "'\\" + char + "'") + "'";

export function plan(scope: Scope, requested = scope.assignment.child) {
  const { assignment: a, manager, direction, accepted } = scope;
  present(a.intent, a.parent, a.project, a.phase, a.primary, a.checkout, a.branch, a.brief, a.version,
    a.obligation, scope.guide, scope.adapter, manager.process, ...a.paths, ...a.generated, ...a.checks);
  const runtimes = ["agy", "pi", "claudecode", "codex"];
  requireProof(requested === a.child && runtimes.includes(a.issuer) && runtimes.includes(a.child) &&
    (a.child === "agy" || a.issuer === "agy") && trackedWorktreeTicket.test(a.ticket) &&
    /^d-[a-f0-9]{6}$/.test(a.parent) && /^[\w.-]+$/.test(a.phase) && /^[a-f0-9]{40}$/.test(a.start) &&
    Number.isSafeInteger(a.attempt) && a.attempt > 0 && a.paths.length && a.checks.length);
  requireProof(manager.id === a.parent && manager.runtime === a.issuer && manager.project === a.project &&
    manager.primary === a.primary && manager.ticket === a.ticket && manager.team === "builder" &&
    manager.mode === "manager" && manager.status === "running" && accepted.ticket === a.ticket &&
    accepted.project === a.project && accepted.version === a.version && accepted.branch === a.branch);
  requireProof(realpathSync(a.primary) === a.primary && realpathSync(a.checkout) === a.checkout &&
    a.primary !== a.checkout && fileDigest(a.brief) === a.digest);
  if (a.route === "pane") {
    requireProof(direction?.intent === a.intent && direction.parent === a.parent);
    present(direction.pane, direction.operator);
  } else requireProof(a.route === "background" && !direction);
  requireProof(a.declaration.kind === "pair" && a.declaration.effects.filter(e => e.kind === "phase").length === 1 &&
    a.declaration.effects.some(e =>
    e.kind === "phase" && e.operation === "change" && e.target === a.checkout && e.id === a.obligation && e.before === a.start));
  const objective = `${a.ticket} ${a.phase} parent ${a.parent} start ${a.start}: follow brief ${a.brief} sha256 ${a.digest}`;
  requireProof(objective.length <= 1024);
  const args = ["--team", "builder", "--mode", "implement", "--ticket", a.ticket, "--ticket-worktree",
    ...(a.route === "background" ? ["--headless"] : []), "--objective", objective];
  const cli = a.child === "claudecode" ? "claude" : a.child;
  const ref = a.declaration.ref;
  const notice = disclosure({ "result-ref": ref }, a.declaration);
  if (a.child === "agy") {
    args.push("--result-ref", ref);
    const parsed = parseAgyOptions(args);
    requireProof(parsed && disclosure(parsed, a.declaration) === notice);
  } else {
    const parsed = parseTrackedRunArgs(args, { cli, runtime: a.child });
    requireProof("ticketWorktree" in parsed && parsed.ticketWorktree && parsed.objective === objective);
  }
  const command = "cd " + quote(a.primary) + " && pa run " + cli + " " + args.map(quote).join(" ");
  return { command, args, notice };
}

export function same(actual: unknown, expected: unknown) {
  requireProof(isDeepStrictEqual(actual, expected));
}
