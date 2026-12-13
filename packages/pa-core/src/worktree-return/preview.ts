// PAP-433 P1: strictly read-only preview. One Treehouse status read, then per-slot
// eligibility. Preview never returns a slot, so "Returned" is always 0 here;
// "Available now" counts unleased slots Treehouse reports as available.
import { spawnSync } from "node:child_process";
import { TreehouseClient, MAX_TREEHOUSE_JSON_BYTES, TREEHOUSE_TIMEOUT_MS, type TreehouseCommandRunner } from "../deploy/treehouse.js";
import { evaluateWorktreeReturn, type CheckoutOwnerObservation, type EligibilityInput, type EligibilityResult, type PoolSlotObservation, type WorktreeReturnVerdict } from "./eligibility.js";
import type { WorktreeBinding } from "./state.js";

export const WORKTREE_RETURN_PREVIEW_SCHEMA = "pa-worktree-return-preview/v1";

export interface PreviewSlot extends Omit<EligibilityResult, "verdict"> {
  /** "free" rows are unleased slots; they are never returned and only counted. */
  readonly kind: "leased" | "free";
  readonly verdict: WorktreeReturnVerdict | "free";
}

export interface WorktreeReturnPreview {
  readonly schema: typeof WORKTREE_RETURN_PREVIEW_SCHEMA;
  readonly repoKey: string;
  readonly targetBranch: string;
  readonly slots: readonly PreviewSlot[];
  readonly totals: { readonly returnedVerified: 0; readonly availableNow: number; readonly verdicts: Readonly<Record<WorktreeReturnVerdict, number>> };
}

export interface PreviewInput extends Omit<EligibilityInput, "slot" | "pool"> {
  readonly observePool: () => readonly PoolSlotObservation[];
}

export function previewWorktreeReturns(input: PreviewInput): WorktreeReturnPreview {
  const { observePool, ...shared } = input;
  const pool = observePool();
  const verdicts: Record<WorktreeReturnVerdict, number> = { ready: 0, "generated-to-move": 0, "in-use": 0, wait: 0, "needs-review": 0 };
  let availableNow = 0;
  const slots = pool.map((slot): PreviewSlot => {
    if (!slot.leased) {
      const available = slot.state === "available" && slot.processes === 0;
      if (available) availableNow += 1;
      return Object.freeze({ kind: "free", path: slot.path, verdict: "free" as const, reason: available ? "available" : `unleased, Treehouse state ${slot.state ?? "unknown"}`, generated: [] });
    }
    const result = evaluateWorktreeReturn({ ...shared, slot, pool });
    verdicts[result.verdict] += 1;
    return Object.freeze({ kind: "leased", ...result });
  });
  return Object.freeze({ schema: WORKTREE_RETURN_PREVIEW_SCHEMA, repoKey: input.repoKey, targetBranch: input.targetBranch, slots: Object.freeze(slots),
    totals: Object.freeze({ returnedVerified: 0 as const, availableNow, verdicts: Object.freeze(verdicts) }) });
}

/** One status read through the shared pinned client (version preflight and strict
 * schema), keeping the raw `status` and `processes` fields of the same bytes. */
export function observeTreehousePool(repoRoot: string, options: { env?: NodeJS.ProcessEnv; binary?: string } = {}): PoolSlotObservation[] {
  const env = options.env ?? process.env;
  const binary = options.binary ?? env["PA_TREEHOUSE_BINARY"] ?? "treehouse";
  let captured: Buffer | undefined;
  const run: TreehouseCommandRunner = (args, cwd) => {
    const result = spawnSync(binary, [...args], { cwd, env, encoding: "buffer", stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_TREEHOUSE_JSON_BYTES + 1, timeout: TREEHOUSE_TIMEOUT_MS, killSignal: "SIGKILL" });
    const stdout = Buffer.from(result.stdout ?? Buffer.alloc(0));
    if (args[0] === "status") captured = stdout;
    return { status: result.status, stdout, stderr: Buffer.from(result.stderr ?? Buffer.alloc(0)), ...(result.error ? { error: result.error } : {}) };
  };
  const entries = new TreehouseClient({ run, env, binary }).status(repoRoot);
  const raw = JSON.parse(captured!.toString("utf8")) as Array<{ path: string; status?: unknown; processes?: unknown }>;
  return entries.map((entry, index) => {
    const row = raw[index]!;
    if (row.path !== entry.path) throw new Error("Treehouse status rows changed during parsing");
    return Object.freeze({ ...entry, ...(typeof row.status === "string" ? { state: row.status } : {}), ...(Array.isArray(row.processes) ? { processes: row.processes.length } : {}) });
  });
}

/** Registry projection: every path a deployment row names for its checkout. */
export function checkoutOwnersFrom(rows: readonly { deploy_id: string; status: string; pid?: number; repo?: string; worktree_root?: string; treehouse_path?: string }[]): CheckoutOwnerObservation[] {
  return rows.map(row => ({ deployId: row.deploy_id, status: row.status, ...(row.pid !== undefined && row.pid !== null ? { pid: row.pid } : {}),
    paths: [row.repo, row.worktree_root, row.treehouse_path].filter((path): path is string => typeof path === "string") }));
}

const safe = (value: string): string => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");

/** Human view: one block per leased slot, then totals. No color. */
export function formatWorktreeReturnPreview(preview: WorktreeReturnPreview): string[] {
  const lines = [`Worktree return preview for ${safe(preview.repoKey)} (read-only; target ${safe(preview.targetBranch)}; nothing was returned or changed)`, ""];
  const leased = preview.slots.filter(slot => slot.kind === "leased");
  if (!leased.length) lines.push("No leased slots.", "");
  for (const slot of leased) {
    lines.push(`${slot.verdict.padEnd(17)} ${safe(slot.ticket ?? "-")}  ${safe(slot.path)}`);
    lines.push(`  branch ${safe(slot.branch ?? "-")} · tip ${slot.tip ? slot.tip.slice(0, 12) : "-"} · proof ${safe(slot.proof ?? "-")}`);
    lines.push(`  reason: ${safe(slot.reason)}`);
    for (const path of slot.generated) lines.push(`  generated: ${safe(path)}`);
  }
  const v = preview.totals.verdicts;
  if (leased.length) lines.push("");
  lines.push(`Verdicts: ready ${v.ready} · generated-to-move ${v["generated-to-move"]} · in-use ${v["in-use"]} · wait ${v.wait} · needs-review ${v["needs-review"]}`);
  lines.push(`Returned ${preview.totals.returnedVerified} (verified) · Available now ${preview.totals.availableNow}`);
  return lines;
}

export type { WorktreeBinding };
