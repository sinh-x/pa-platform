import { closeSync, constants, fstatSync, openSync, writeFileSync } from "node:fs";
import { createActivityEvent, getActivityLogPath } from "../../activity/index.js";
import { collectGitDisplaySummary } from "../../context/git-summary.js";
import { assertNoSensitiveMatch } from "../../sensitive-patterns.js";
import { digest, requireProof, validateRequest, type TaskChange } from "../task-history.js";
import { taskJournal } from "../task-journal.js";
import { deploymentTaskDurationMs } from "../task-snapshot.js";
import { channel, parse, type Action, type Event, type Host, type Payload } from "./channel.js";
import { operate } from "./operations.js";

function tasks(journal: ReturnType<typeof taskJournal>) {
  const view = journal.read();
  if (view.state === "unavailable") return { ...view, active: null, total: null };
  const at = view.state === "current" ? new Date().toISOString() : view.frozenAt;
  const rows = view.snapshot.tasks.map(task => ({ ...task, durationMs: deploymentTaskDurationMs(task, at) ?? null }));
  return { ...view, asOf: at, rows, active: rows.find(t => t.status === "in_progress")?.id ?? null,
    total: rows.length, completed: rows.filter(t => t.status === "completed").length };
}

function observed(host: Host) {
  const sample = host.evidence();
  if (!sample || !Number.isFinite(sample.observedAt)) return { state: "unknown", model: null, usage: null, context: null, related: null };
  const age = Date.now() - sample.observedAt;
  const fresh = age >= 0 && age <= 30_000;
  const count = (value?: number) => Number.isSafeInteger(value) && value! >= 0 ? value : null;
  return { state: fresh ? "current" : "stale", observedAt: sample.observedAt,
    model: sample.model ?? null, usage: count(sample.usageTokens), context: count(sample.contextTokens),
    related: sample.related.map(({ deploymentId, relation, alive }) =>
      ({ deploymentId, relation, liveness: fresh && typeof alive === "boolean" ? alive : "unverified" })) };
}

// Keep the ordinary PA event format without following a replaced log.
function activity(directory: string, deployId: string, action: Action, sequence: number, reconciled: boolean, allowed: boolean) {
  const record = createActivityEvent({ deployId, source: "agy", kind: allowed ? "tool_result" : "error",
    body: "", metadata: { action, sequence, reconciled, allowed } });
  const fd = openSync(getActivityLogPath(deployId, directory), constants.O_WRONLY | constants.O_CREAT |
    constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    requireProof(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.());
    writeFileSync(fd, JSON.stringify(record) + "\n");
  } finally { closeSync(fd); }
}

type Receipt = { payload: string; readback?: () => unknown };

// A single private endpoint per controlled launch. No command-line or
// environment-derived caller. The host serializes messages and owns delivery.
export function controlledSession(host: Host) {
  const { binding, current, directory } = channel(host);
  const { deploymentId } = binding;
  const selected = new Set(host.selected);
  const resources = [...new Set(host.resources)];
  const generation = digest(binding);
  const print = host.print;
  const receipts = new Map<string, Receipt>();
  let sequence = 0, busy = false, display = host.display, terse = host.terse;
  let pending: { id: string; turn: string } | undefined;

  async function run(input: Payload, event: Event, ticket: string | null, requestId: string,
    check: () => void, remember: (read: () => unknown) => void) {
    const journal = taskJournal(directory, deploymentId, generation, check);
    switch (input.action) {
      case "task": {
        const change = input.change as TaskChange;
        requireProof(change.action !== "external" && change.action !== "initialize");
        validateRequest({ change, operation: requestId, predecessor: null });
        const result = journal.submit(requestId, change);
        requireProof(result.state === "committed" || result.state === "replay" || result.state === "rejected");
        const read = () => {
          const view = tasks(journal);
          if (result.state !== "rejected") requireProof(view.state === "current" && view.revision >= result.revision);
          return { result, view };
        };
        remember(read);
        return read();
      }
      case "tasks": return tasks(journal);
      case "display": display = input.enabled === true; return { display };
      case "terse": terse = input.enabled === true; return { terse };
      case "frame":
      case "status": {
        if (input.action === "frame" && !display) return { display: false };
        const git = await collectGitDisplaySummary(binding.checkout);
        check();
        const progress = selected.has("tasks") ? tasks(journal) : null;
        const context = { deploymentId, team: binding.team, mode: binding.mode, directory: binding.checkout,
          launchTicket: binding.launchTicket, ticket, git, evidence: observed(host), display, terse,
          badge: terse ? "Terse on" : "Terse off", sequence, turn: event.turn };
        if (input.action === "frame") return { ...context, active: progress?.active ?? null, total: progress?.total ?? null };
        return { ...context, progress, helpers: [...selected], resources, unanswered: !!pending };
      }
      case "ask": {
        requireProof(!pending);
        pending = { id: requestId, turn: event.turn };
        if (print) return { state: "unresolved", disposition: "partial", id: requestId };
        host.ask(requestId, String(input.question));
        return { state: "waiting", id: requestId };
      }
      case "reply": {
        requireProof(!print && pending?.turn === event.turn);
        const answer = host.response();
        check();
        requireProof(answer && answer.id === pending.id && answer.turn === pending.turn &&
          typeof answer.answer === "string" && answer.answer.trim() && answer.answer.length <= 4096);
        assertNoSensitiveMatch("content", answer.answer);
        return { state: "answered", answer: answer.answer };
      }
      default: return operate(input, { binding, ticket, requestId, directory, check, remember });
    }
  }

  return async function receive(envelope: Event, raw: string) {
    if (busy) return { state: "blocked" } as const;
    busy = true;
    let started = false;
    try {
      const event = Object.freeze({ ...envelope });
      const ticket = current(event);
      requireProof(Number.isSafeInteger(event.sequence) && event.sequence === sequence + 1 &&
        typeof event.intent === "string" && event.intent.trim() === event.intent && /^[a-zA-Z0-9_-]{1,96}$/.test(event.intent));
      sequence++;
      const input = parse(raw);
      const { action } = input;
      const payload = digest(input);
      const check = () => {
        const now = current(event);
        requireProof((now === ticket || action === "associate" && now === input.ticket) &&
          selected.has(action) && host.authorize(event, action, now, structuredClone(input)) === true);
      };
      check();
      const requestId = digest({ generation, intent: event.intent });
      const prior = receipts.get(requestId);
      const receipt: Receipt = { payload };
      let data: unknown;
      if (prior) {
        requireProof(prior.payload === payload && prior.readback);
        started = true;
        data = prior.readback();
      } else {
        requireProof(receipts.size < 10000);
        receipts.set(requestId, receipt);
        started = true;
        data = await run(input, event, ticket, requestId, check, read => { receipt.readback = read; });
      }
      check();
      const output = structuredClone(data);
      const allowed = host.allowDelivery(action, structuredClone(output)) === true;
      check();
      activity(directory, deploymentId, action, sequence, !!prior, allowed);
      requireProof(allowed);
      check();
      if (action === "reply") pending = undefined;
      return { state: "verified", requestId, reconciled: !!prior, data: output } as const;
    } catch {
      return { state: started ? "unconfirmed" : "blocked" } as const;
    } finally { busy = false; }
  };
}
