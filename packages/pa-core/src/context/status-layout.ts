/*
 * PAP-456 shared status-line layout.
 *
 * Pure: no Git, registry or filesystem access. Adapters collect verified
 * inputs, pass bounded values and the usable terminal cells, and choose how to
 * style each semantic fragment. Width only changes presentation: task, ticket
 * and Git values are never changed or cut mid-field.
 */

import { NO_TASK_TOOLS, deploymentTaskDurationMs, formatTaskSeconds, sanitizeDeploymentTaskText, shortClaudeNotice } from "../deploy/task-snapshot.js";
import type { GitDisplaySummary } from "./git-summary.js";
import type { PaContextSnapshot } from "./context-state.js";
import { contextClock, taskSegment } from "./render.js";

export type StatusKind =
  | "model" | "effort" | "path" | "branch" | "git" | "add" | "del" | "untracked"
  | "identity" | "deployment" | "ticket" | "progress" | "task" | "time" | "context" | "label" | "separator" | "warning";

export interface StatusFragment { text: string; kind: StatusKind }
/** A group is never split: it stays whole or is omitted as optional text. */
export type StatusGroup = StatusFragment[];
export interface StatusRow {
  groups: StatusGroup[];
  /** Groups from this index are right-aligned when padding fits. */
  split?: number;
}

export type StatusTicket = { state: "ok"; id: string; stale?: boolean } | { state: "none"; stale?: boolean } | { state: "unknown" };
export type StatusTasks =
  | { state: "hidden" }
  | { state: "unavailable" }
  | { state: "empty" }
  | { state: "waiting"; text: string }
  | { state: "notice"; text: string; completed?: number; total?: number }
  | { state: "ok"; completed: number; total: number; active?: { id: number; parentId?: number; text: string; elapsedMs?: number; estimateSeconds?: number } };

export interface StatusDisplayInput {
  /** Omit model and effort where the host already shows them (Pi). */
  model?: { name?: string; effort?: string; effortUnsupported?: boolean };
  cwd?: string;
  home?: string;
  git?: GitDisplaySummary;
  /** Host-reported context use, 0–100. */
  contextPercent?: number;
  identity: { state: "unavailable" } | { state: "ok"; team?: string; mode?: string; deployment: string; ticket: StatusTicket };
  tasks: StatusTasks;
}

export interface StatusLayoutOptions {
  /** Usable cells after host padding. Unknown: the wide layout, left for host wrapping. */
  width?: number;
  /** Rows the host can show; at least 2. Three allows the narrow layout. */
  maxRows?: number;
}

export interface StatusLayout {
  rows: StatusRow[];
  variant: "wide" | "narrow" | "compact";
  /** Required groups still did not fit: the host owner must resolve this viewport. */
  overflow: boolean;
  /** Group separator: the compact treatment drops the dots. */
  separator: string;
}

export const STATUS_SEPARATOR = " · ";
const PAD_MIN = 3;
const MAX_FIELD = 120;

// ---------------------------------------------------------------- input mapping

/** Build the identity and task inputs from a verified context snapshot. */
export function statusIdentityFromSnapshot(snapshot: PaContextSnapshot): StatusDisplayInput["identity"] {
  const d = snapshot.deployment;
  if (!d.available || !d.id) return { state: "unavailable" };
  const ticket: StatusTicket = d.projectionAvailable && !d.stale
    ? d.ticket ? { state: "ok", id: d.ticket } : { state: "none" }
    : d.lastVerifiedTicket ? { state: "ok", id: d.lastVerifiedTicket, stale: true }
      : d.lastVerifiedNone ? { state: "none", stale: true } : { state: "unknown" };
  return { state: "ok", deployment: d.id, ...(d.team ? { team: d.team } : {}), ...(d.mode ? { mode: d.mode } : {}), ticket };
}

/**
 * Only a readable list is empty. `available` is false when the list could not
 * be read, which must not render as "No task added yet".
 */
export function statusTasksFromSnapshot(snapshot: PaContextSnapshot, options: { hidden?: boolean; available?: boolean } = {}): StatusTasks {
  if (options.hidden) return { state: "hidden" };
  const todo = snapshot.todo;
  // A session without task tools is no fault either, so its sentence is neither cut nor a warning.
  if (todo.waiting || todo.notice === NO_TASK_TOOLS) return { state: "waiting", text: taskSegment(todo, contextClock(snapshot)) };
  if (todo.notice && !todo.frozenAt) return { state: "notice", text: todo.notice };
  if (options.available === false) return { state: "unavailable" };
  if (todo.notice) return { state: "notice", text: todo.notice, completed: todo.completed, total: todo.total };
  if (todo.total === 0) return { state: "empty" };
  const active = todo.active;
  if (!active) return { state: "ok", completed: todo.completed, total: todo.total };
  const { asOf } = contextClock(snapshot);
  const elapsedMs = asOf ? deploymentTaskDurationMs(active, asOf) : undefined;
  return { state: "ok", completed: todo.completed, total: todo.total, active: {
    id: active.id, text: active.text,
    ...(active.parentId !== undefined ? { parentId: active.parentId } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(active.estimateSeconds ? { estimateSeconds: active.estimateSeconds } : {}),
  } };
}

// ---------------------------------------------------------------- text helpers

export function cleanStatusText(value: unknown, max = MAX_FIELD): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = sanitizeDeploymentTaskText(value, { emojiJoiners: true });
  if (!text) return undefined;
  return cellWidth(text) <= max ? text : clipCells(text, max - 1) + "…";
}

// Constructing a segmenter takes tens of milliseconds, a large share of the
// Claude status budget. Build it only for text that needs it. Printable ASCII
// and the layout's own separators never combine and take one cell each.
const simple = /^[ -~·…↑↓’]*$/;
let segmenter: Intl.Segmenter | undefined;
const graphemes = (text: string) => (segmenter ??= new Intl.Segmenter("en", { granularity: "grapheme" })).segment(text);

/** A joined emoji, flag or keycap occupies a single wide terminal glyph. */
function graphemeWidth(segment: string): number {
  if (/^[\p{Mn}\p{Me}\p{Cf}]+$/u.test(segment)) return 0;
  if (/\p{Emoji_Presentation}|\p{Emoji}\uFE0F|\u20E3/u.test(segment)) return 2;
  return /^[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3FFFD}]/u.test(segment) ? 2 : 1;
}

/** Measure and clip by the same boundaries, including accents and emoji. */
export function cellWidth(text: string): number {
  if (simple.test(text)) return text.length;
  let width = 0;
  for (const { segment } of graphemes(text)) width += graphemeWidth(segment);
  return width;
}

function clipCells(text: string, cells: number): string {
  if (simple.test(text)) return text.slice(0, Math.max(0, cells));
  for (const { segment, index } of graphemes(text)) {
    cells -= graphemeWidth(segment);
    if (cells < 0) return text.slice(0, index);
  }
  return text;
}

function homePath(cwd: string, home?: string): string {
  if (home && home.length > 1 && (cwd === home || cwd.startsWith(home.endsWith("/") ? home : home + "/"))) return "~" + cwd.slice(home.replace(/\/$/, "").length);
  return cwd;
}

const lastSegment = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;

// ---------------------------------------------------------------- groups

interface Detail {
  /** 0 full, 1 shortened path and branch, 2 compact abbreviations. */
  shorten: 0 | 1 | 2;
  taskText: boolean;
  context: boolean;
  elapsed: boolean;
  compact: boolean;
}

const f = (text: string, kind: StatusKind): StatusFragment => ({ text, kind });

function modelGroup(input: StatusDisplayInput): StatusGroup | undefined {
  if (!input.model) return;
  const name = cleanStatusText(input.model.name, 48) ?? "model ?";
  const effort = input.model.effortUnsupported ? undefined : cleanStatusText(input.model.effort, 16) ?? "effort ?";
  return effort ? [f(name, "model"), f(" ", "label"), f(effort, "effort")] : [f(name, "model")];
}

function pathGroup(input: StatusDisplayInput, detail: Detail): StatusGroup | undefined {
  const cwd = cleanStatusText(input.cwd, 4096);
  if (!cwd) return [f("directory ?", "warning")];
  const full = homePath(cwd, input.home);
  if (detail.shorten === 0) return [f(full, "path")];
  const base = lastSegment(full);
  if (base === full || full === "~") return [f(full, "path")];
  return [f("…/" + (detail.shorten === 2 ? abbreviate(base, "first") : base), "path")];
}

function branchGroup(input: StatusDisplayInput, detail: Detail): StatusGroup | undefined {
  const git = input.git;
  if (!git) return;
  if (git.state === "not-git") return [f("no git", "label")];
  if (git.state === "unavailable") return [f("git ?", "warning")];
  if (git.detached) return [f("detached", "branch")];
  const name = cleanStatusText(git.branch, 200) ?? "branch ?";
  const label = git.unborn ? `${name} (unborn)` : name;
  if (detail.shorten === 0 || !name.includes("/")) return [f(label, "branch")];
  const tail = lastSegment(name);
  return [f("…/" + (detail.shorten === 2 ? abbreviate(tail, "last") : tail) + (git.unborn ? " (unborn)" : ""), "branch")];
}

/** …/pa for pa-platform and …/ui for PAP-456-ui; only a visible shortening. */
function abbreviate(segment: string, which: "first" | "last"): string {
  const parts = segment.split(/[-_.]/).filter(Boolean);
  const part = which === "first" ? parts[0] : parts[parts.length - 1];
  return part && part !== segment ? part : segment;
}

function comparisonGroup(input: StatusDisplayInput, detail: Detail): StatusGroup | undefined {
  const git = input.git;
  if (!git || git.state === "not-git") return;
  const c = git.comparison;
  const base = c.state !== "off" && c.base ? cleanStatusText(c.base, 60) : undefined;
  if (c.state === "off") return [f(detail.compact ? "cmp off" : "comparison off", "label")];
  if (c.state === "unknown") return base
    ? [f(detail.compact ? "↑?↓?" : "↑? ↓?", "warning"), f(detail.compact ? ":" : " vs ", "label"), f(base, "git")]
    : [f(detail.compact ? "cmp ?" : "comparison ?", "warning")];
  return detail.compact
    ? [f(`↑${c.ahead}↓${c.behind}`, "git"), f(":", "label"), f(base!, "git")]
    : [f(`↑${c.ahead} ↓${c.behind}`, "git"), f(" vs ", "label"), f(base!, "git")];
}

function committedGroup(input: StatusDisplayInput, detail: Detail): StatusGroup | undefined {
  const git = input.git;
  const c = git?.committed;
  if (!git || git.state !== "ok" || !c) return;
  const sep = detail.compact ? "" : " ";
  if (c.state === "unknown") return [f("C" + sep + "?", "warning")];
  if (c.files === 0) return [f(`C${sep}0${detail.compact ? "" : "f"}`, "label")];
  return [f(`C${sep}${c.files}${detail.compact ? "" : "f"}`, "label"), f(` +${c.additions}`.slice(detail.compact ? 1 : 0), "add"), f(`${detail.compact ? "" : " "}-${c.deletions}`, "del")];
}

function localGroup(input: StatusDisplayInput, detail: Detail): StatusGroup | undefined {
  const git = input.git;
  if (!git || git.state === "not-git") return;
  const l = git.local;
  const sep = detail.compact ? "" : " ";
  if (!l || l.state === "unknown") return [f("L" + sep + "?", "warning")];
  const untracked = l.untracked ? [f(` ${l.untracked}u`, "untracked")] : [];
  if (l.files === 0) return l.untracked ? [f("L", "label"), ...untracked] : [f("L clean", "label")];
  const files = f(`L${sep}${l.files}${detail.compact ? "" : "f"}`, "label");
  if (!l.linesKnown) return [files, ...untracked];
  return [files, f(`${detail.compact ? "" : " "}+${l.additions}`, "add"), f(`${detail.compact ? "" : " "}-${l.deletions}`, "del"), ...untracked];
}

function contextGroup(input: StatusDisplayInput, detail: Detail): StatusGroup | undefined {
  const value = input.contextPercent;
  if (!detail.context || typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return;
  return [f(`ctx ${Math.round(value)}%`, "context")];
}

function identityGroups(input: StatusDisplayInput, detail: Detail): StatusGroup[] {
  const id = input.identity;
  // An ordinary session can still have its own local task list.
  if (id.state === "unavailable") return [[f("PA unavailable", "warning")], ...taskGroups(input.tasks, detail)];
  const groups: StatusGroup[] = [];
  const role = [cleanStatusText(id.team, 40), cleanStatusText(id.mode, 40)].filter(Boolean).join("/");
  if (role) groups.push([f(role, "identity")]);
  groups.push([f(cleanStatusText(id.deployment, 64) ?? "d-?", "deployment")]);
  const t = id.ticket;
  groups.push(t.state === "ok" ? [f((cleanStatusText(t.id, 64) ?? "?") + (t.stale ? "~" : ""), "ticket")]
    : t.state === "none" ? [f("<>" + (t.stale ? "~" : ""), "ticket")] : [f("ticket ?", "warning")]);
  groups.push(...taskGroups(input.tasks, detail));
  return groups;
}

function taskGroups(tasks: StatusTasks, detail: Detail): StatusGroup[] {
  switch (tasks.state) {
    case "hidden": return [];
    case "unavailable": return [[f("Tasks unavailable", "warning")]];
    case "empty": return [[f("No task added yet", "progress")]];
    case "waiting": return [[f(tasks.text, "progress")]];
    case "notice": {
      const count = tasks.total !== undefined ? [[f(`${tasks.completed ?? 0}/${tasks.total}`, "progress")]] : [];
      const short = shortClaudeNotice(tasks.text);
      const text = (!detail.taskText && short) || cleanStatusText(tasks.text, detail.taskText ? 72 : 24) || "Tasks unavailable";
      // This count is not current, so it never stands without the sentence.
      if (short && count.length) return [[...count[0]!, f(" · ", "separator"), f(text, "warning")]];
      return [...count, [f(text, "warning")]];
    }
    case "ok": {
      const groups: StatusGroup[] = [[f(`${tasks.completed}/${tasks.total}`, "progress")]];
      const active = tasks.active;
      if (!active) return groups;
      if (detail.taskText) {
        const name = cleanStatusText(active.text, 28) ?? "";
        const path = active.parentId !== undefined ? `#${active.parentId} › #${active.id}` : `#${active.id}`;
        groups.push([f(path, "label"), ...(name ? [f(" " + name, "task")] : [])]);
      }
      if (detail.elapsed && active.elapsedMs !== undefined) {
        const estimate = active.estimateSeconds && detail.taskText ? " / est " + formatTaskSeconds(active.estimateSeconds) : "";
        groups.push([f(formatTaskSeconds(active.elapsedMs / 1000) + estimate, "time")]);
      }
      return groups;
    }
  }
}

// ---------------------------------------------------------------- layout

const compactGroups = (groups: (StatusGroup | undefined)[]) => groups.filter((group): group is StatusGroup => !!group && group.length > 0);

function wideRows(input: StatusDisplayInput, detail: Detail): StatusRow[] {
  const first = compactGroups([modelGroup(input), pathGroup(input, detail), branchGroup(input, detail), comparisonGroup(input, detail), contextGroup(input, detail)]);
  const left = identityGroups(input, detail);
  const right = compactGroups([committedGroup(input, detail), localGroup(input, detail)]);
  return [{ groups: first }, { groups: [...left, ...right], split: left.length }];
}

function narrowRows(input: StatusDisplayInput, detail: Detail): StatusRow[] {
  const first = compactGroups([modelGroup(input), pathGroup(input, detail), branchGroup(input, detail), contextGroup(input, detail)]);
  const git = compactGroups([comparisonGroup(input, detail), committedGroup(input, detail), localGroup(input, detail)]);
  return [{ groups: first }, ...(git.length ? [{ groups: git }] : []), { groups: identityGroups(input, detail) }];
}

function compactRows(input: StatusDisplayInput, detail: Detail): StatusRow[] {
  const first = compactGroups([modelGroup(input), pathGroup(input, detail), branchGroup(input, detail), comparisonGroup(input, detail), committedGroup(input, detail), contextGroup(input, detail)]);
  const second = [...identityGroups(input, detail), ...compactGroups([localGroup(input, detail)])];
  return [{ groups: first }, { groups: second }];
}

const LADDER: Omit<Detail, "compact">[] = [
  { shorten: 0, taskText: true, context: true, elapsed: true },
  { shorten: 1, taskText: true, context: true, elapsed: true },
  { shorten: 1, taskText: false, context: true, elapsed: true },
  { shorten: 1, taskText: false, context: false, elapsed: true },
  { shorten: 1, taskText: false, context: false, elapsed: false },
];

/**
 * Session groups (identity, ticket and tasks) for hosts that compose their own
 * rows around native fields, such as Pi.
 */
export function sessionStatusGroups(input: StatusDisplayInput, options: { taskText?: boolean; elapsed?: boolean } = {}): StatusGroup[] {
  return identityGroups(input, { ...LADDER[0]!, compact: false, taskText: options.taskText ?? true, elapsed: options.elapsed ?? true });
}

/** Comparison, committed and local groups, whole or compact. */
export function gitStatusGroups(input: StatusDisplayInput, options: { compact?: boolean } = {}): StatusGroup[] {
  const detail: Detail = { ...LADDER[0]!, compact: !!options.compact };
  return compactGroups([comparisonGroup(input, detail), committedGroup(input, detail), localGroup(input, detail)]);
}

export function rowText(row: StatusRow, width?: number, separator = STATUS_SEPARATOR): string {
  return fragmentsOfRow(row, width, separator).map(fragment => fragment.text).join("");
}

/** The row as fragments, with separators and any padding as label fragments. */
export function fragmentsOfRow(row: StatusRow, width?: number, separator = STATUS_SEPARATOR): StatusFragment[] {
  const join = (groups: StatusGroup[], sep: string) => groups.flatMap((group, index) => index ? [f(sep, "separator"), ...group] : group);
  const split = row.split ?? row.groups.length;
  const left = row.groups.slice(0, split);
  const right = row.groups.slice(split);
  if (!right.length || !left.length) return join(row.groups, separator);
  const leftFragments = join(left, separator);
  const rightFragments = join(right, separator);
  const used = cellWidth(leftFragments.map(x => x.text).join("")) + cellWidth(rightFragments.map(x => x.text).join(""));
  const gap = width !== undefined && width - used >= PAD_MIN ? " ".repeat(width - used) : separator;
  return [...leftFragments, f(gap, "separator"), ...rightFragments];
}

const COMPACT_SEPARATOR = " ";
const fits = (rows: StatusRow[], width: number, padded: boolean, separator: string) =>
  rows.every(row => cellWidth(rowText(padded ? row : { groups: row.groups }, padded ? width : undefined, separator)) <= width);

/**
 * Fit the display to the usable width: collapse padding, shorten paths, then
 * omit task text, context and elapsed time before compressing Git groups. A
 * three-row narrow layout is preferred to the two-row compact one.
 */
export function layoutStatusLine(input: StatusDisplayInput, options: StatusLayoutOptions = {}): StatusLayout {
  const width = options.width !== undefined && Number.isFinite(options.width) ? Math.max(1, Math.floor(options.width)) : undefined;
  const maxRows = Math.max(2, options.maxRows ?? 3);
  if (width === undefined) return { rows: wideRows(input, { ...LADDER[0]!, compact: false }), variant: "wide", overflow: false, separator: STATUS_SEPARATOR };

  // Two rows keep the full ladder; with a third row available the wide layout
  // only collapses padding and shortens paths before moving Git to its own row.
  const attempts: { variant: StatusLayout["variant"]; rows: (detail: Detail) => StatusRow[]; compact: boolean; steps: number }[] = [
    { variant: "wide", rows: d => wideRows(input, d), compact: false, steps: maxRows >= 3 ? 2 : LADDER.length },
    ...(maxRows >= 3 ? [
      { variant: "narrow" as const, rows: (d: Detail) => narrowRows(input, d), compact: false, steps: LADDER.length },
      { variant: "compact" as const, rows: (d: Detail) => narrowRows(input, d), compact: true, steps: LADDER.length },
    ] : []),
    { variant: "compact", rows: d => compactRows(input, d), compact: true, steps: LADDER.length },
  ];
  for (const attempt of attempts) {
    for (const [index, step] of LADDER.slice(0, attempt.steps).entries()) {
      const detail: Detail = { ...step, compact: attempt.compact, shorten: attempt.compact && index > 0 ? 2 : step.shorten };
      const rows = attempt.rows(detail);
      if (rows.length > maxRows) continue;
      const separator = attempt.compact ? COMPACT_SEPARATOR : STATUS_SEPARATOR;
      // The first step keeps padding; every later step collapses it.
      if (index === 0 && attempt.variant === "wide" && fits(rows, width, true, separator)) return { rows, variant: attempt.variant, overflow: false, separator };
      if (fits(rows, width, false, separator)) return { rows: rows.map(row => ({ groups: row.groups })), variant: attempt.variant, overflow: false, separator };
    }
  }
  // Required groups do not fit. Keep whole groups and mark the overflow
  // instead of cutting a number or an identifier.
  const last = attempts[attempts.length - 1]!;
  const rows = last.rows({ ...LADDER[LADDER.length - 1]!, compact: true, shorten: 2 }).map(row => {
    const kept: StatusGroup[] = [];
    for (const group of row.groups) {
      const candidate = { groups: [...kept, group] };
      if (cellWidth(rowText(candidate, undefined, COMPACT_SEPARATOR)) + 2 > width && kept.length) break;
      kept.push(group);
    }
    return { groups: kept.length < row.groups.length ? [...kept, [f("›", "warning")]] : kept };
  });
  return { rows, variant: "compact", overflow: true, separator: COMPACT_SEPARATOR };
}

/** Plain lines; padding only where the chosen layout kept it. */
export function statusLayoutLines(layout: StatusLayout, width?: number): string[] {
  return layout.rows.map(row => rowText(row, width, layout.separator).replace(/\s+$/u, ""));
}

const ANSI: Partial<Record<StatusKind, string>> = {
  model: "33", effort: "33", path: "32", add: "32", branch: "34", git: "34", identity: "35",
  ticket: "36", progress: "36", del: "31", warning: "33", separator: "2",
};

/** ANSI-styled lines. Every fragment resets, so no style reaches the prompt. */
export function statusLayoutAnsi(layout: StatusLayout, width?: number): string[] {
  return layout.rows.map(row => fragmentsOfRow(row, width, layout.separator).map(fragment => {
    const code = ANSI[fragment.kind];
    return code && fragment.text.trim() ? `\u001b[${code}m${fragment.text}\u001b[0m` : fragment.text;
  }).join("").replace(/\s+$/u, ""));
}
