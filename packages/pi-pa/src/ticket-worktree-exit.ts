import { randomBytes } from "node:crypto";
import { assertUnmanagedOperator, formatBoundedFiveFieldDiagnostic, type TicketWorktreeSelectionEvidence } from "@pa-platform/pa-core";
import { worktreeReturnDisplayable, type WorktreeReturnBlocker, type WorktreeReturnResult } from "./ticket-worktree-return.js";

const keep = "Ticket worktree kept. No return was requested.";
const waitMs = 30_000;
const blockers: Record<WorktreeReturnBlocker, string> = {
  busy: "Another run is active or the checkout has a detected process",
  changed: "The selected checkout, branch tip, ticket link or lease no longer matches",
  dirty: "The checkout has local changes, untracked or ignored files, or an in-progress Git operation",
  unmerged: "The selected commit is not integrated into the registered development branch",
  unproven: "The checkout, integration or run-ownership evidence could not be verified",
  approval: "PPA could not persist and verify the approval on the ticket",
  "prior-attempt": "The ticket already records a return attempt for this lease; its outcome must be reconciled first",
};

export function worktreeReturnMessage(result: WorktreeReturnResult): string {
  if (result.outcome === "released") return "Ticket worktree returned to the pool. The ticket branch was kept.";
  const unknown = result.outcome === "unknown";
  const ref = unknown && /^d-[a-f0-9]{6}\/[a-f0-9]{16}$/.test(result.operation) ? ` (${result.operation})` : "";
  const headline = unknown ? `Ticket worktree return outcome unknown${ref}. Do not retry yet.`
    : result.outcome === "retained" && result.reason === "changed" ? "Ticket worktree return not started. The selected identity no longer matches."
      : "Ticket worktree kept. Return was not started.";
  const guidance = formatBoundedFiveFieldDiagnostic({
    condition: unknown ? "The conditional return may have run; release is not verified" : "The return check stopped before the Treehouse request",
    source: "PPA ticket worktree return and Treehouse pool checks",
    reason: result.outcome === "retained" ? blockers[result.reason] : "Treehouse did not provide a confirmed return and matching available-slot readback",
    correction: "Ask the checkout owner to inspect the ticket and selected lease. Impact: read-only inspection. Actor: operator. New approval: not required for inspection. Prerequisite: preserve the checkout and original decision",
    resumeAction: unknown || (result.outcome === "retained" && result.reason === "prior-attempt")
      ? "Continue only after the owner establishes what happened to the original request; do not submit it again blindly"
      : "A future return needs current checks and a fresh operator decision after the blocker is resolved",
  }, 2_000 - headline.length - 2);
  return `${headline}\n\n${guidance}`;
}

interface ExitTerminal {
  authenticate(): void;
  write(text: string): void;
  answer(prompt: string, expected: string | undefined): Promise<boolean>;
}
interface ExitReturnOwner {
  inspect(): WorktreeReturnBlocker | undefined;
  returnAfterConsent(): WorktreeReturnResult;
}

function nativeTerminal(): ExitTerminal {
  const { stdin, stdout, stderr } = process;
  const authenticate = () => {
    assertUnmanagedOperator();
    if (!stdin.isTTY || !stdout.isTTY || !stderr.isTTY || stdin.isRaw || stdin.destroyed || stdin.readableEnded
      || !stderr.writable || stdin.listenerCount("data") || stdin.listenerCount("readable")) throw new Error("Foreground terminal input is unavailable");
  };
  const write = (text: string) => { stderr.write(`${text}\n`); };
  return { authenticate, write, answer: (prompt, expected) => readTicketWorktreeExitAnswer(prompt, expected, write) };
}

/** Do not switch back to raw mode or pass the reply to Treehouse. A one-use
 * challenge generated after Pi stops prevents any queued Pi keystrokes from
 * authorizing release. First line only; EOF, interrupt, oversize or delay keep. */
export function readTicketWorktreeExitAnswer(prompt: string, expected: string | undefined, write: (text: string) => void, timeoutMs = waitMs): Promise<boolean> {
  return new Promise(resolve => {
    const input = process.stdin;
    const wasFlowing = input.readableFlowing;
    let data = Buffer.alloc(0);
    let settled = false;
    const finish = (confirmed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      input.off("data", onData); input.off("end", cancel); input.off("close", cancel); input.off("error", cancel);
      process.off("SIGINT", cancel);
      if (wasFlowing !== true) input.pause();
      resolve(confirmed);
    };
    const cancel = () => finish();
    const onData = (chunk: Buffer | string) => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (data.length + bytes.length > 128 || bytes.includes(3) || bytes.includes(4)) return cancel();
      data = Buffer.concat([data, bytes]);
      const newline = data.indexOf(10);
      if (newline < 0) return;
      if (newline !== data.length - 1 || expected === undefined) return cancel();
      const line = data.subarray(0, newline);
      finish(line.equals(Buffer.from(expected)) || line.equals(Buffer.from(`${expected}\r`)));
    };
    const timeout = setTimeout(cancel, timeoutMs);
    try {
      input.on("data", onData); input.once("end", cancel); input.once("close", cancel); input.once("error", cancel);
      process.once("SIGINT", cancel);
      write(prompt);
      input.resume();
    } catch { cancel(); }
  });
}

/** Run once by the foreground launcher, only after Pi has settled. The
 * interaction has no power to change the Pi exit or registry outcome. */
export async function offerTicketWorktreeReturn(selection: TicketWorktreeSelectionEvidence, makeOwner: () => ExitReturnOwner, terminal = nativeTerminal()): Promise<void> {
  try { terminal.authenticate(); } catch { return; }
  if (!worktreeReturnDisplayable(selection)) { terminal.write(worktreeReturnMessage({ outcome: "retained", reason: "unproven" })); return; }
  const owner = makeOwner(), blocked = owner.inspect();
  const challenge = blocked ? undefined : `yes ${randomBytes(8).toString("hex")}`;
  const identity = [
    `Repository: ${selection.repoKey} (${selection.repoRoot})`, `Ticket: ${selection.ticket}`, `Worktree: ${selection.worktreeRoot}`,
    `Branch: ${selection.branch}`, `HEAD: ${selection.headSha}`, `Lease: ${selection.leaseId} (holder: ${selection.leaseHolder})`,
  ].join("\n");
  const question = blocked ? `Return this ticket worktree? Return is unavailable: ${blockers[blocked]}. Press Enter to keep it.`
    : `Return this ticket worktree to the pool? Type ${challenge} to return it, or press Enter to keep it [default: keep].`;
  let consent = false;
  try { consent = await terminal.answer(`Pi exited.\n${identity}\n${question}`, challenge); terminal.authenticate(); }
  catch { consent = false; }
  if (blocked) terminal.write(worktreeReturnMessage({ outcome: "retained", reason: blocked }));
  else terminal.write(consent ? worktreeReturnMessage(owner.returnAfterConsent()) : keep);
}
