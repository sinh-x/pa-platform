import assert from "node:assert/strict";
import test from "node:test";
import type { GitDisplaySummary } from "../context/git-summary.js";
import { cellWidth, cleanStatusText, layoutStatusLine, statusLayoutAnsi, statusLayoutLines, statusTasksFromSnapshot, statusIdentityFromSnapshot,
  type StatusDisplayInput } from "../context/status-layout.js";
import { initialContextSnapshot } from "../context/context-state.js";

const git: GitDisplaySummary = {
  state: "ok", branch: "feature/PAP-456-ui", head: "a".repeat(40),
  comparison: { state: "ok", base: "develop", ahead: 3, behind: 1 },
  committed: { state: "ok", files: 8, additions: 126, deletions: 34 },
  local: { state: "ok", files: 3, additions: 42, deletions: 8, untracked: 1, linesKnown: true },
};

const active: StatusDisplayInput = {
  model: { name: "GPT-6.3-Astra", effort: "xhigh" },
  cwd: "/home/u/git-repos/sinh-x/tools/pa-platform", home: "/home/u", git, contextPercent: 32,
  identity: { state: "ok", team: "analyst", mode: "analyze", deployment: "d-ba7503", ticket: { state: "ok", id: "PAP-456" } },
  tasks: { state: "ok", completed: 1, total: 4, active: { id: 3, parentId: 1, text: "Compare layouts", elapsedMs: 125_000, estimateSeconds: 480 } },
};

const lines = (input: StatusDisplayInput, width?: number, maxRows?: number) => {
  const layout = layoutStatusLine(input, { width, maxRows });
  return { layout, text: statusLayoutLines(layout, width) };
};

test("AC5: 120 cells keep the wide two-row group order with padding", () => {
  const { layout, text } = lines(active, 120);
  assert.equal(layout.variant, "wide");
  assert.equal(text.length, 2);
  assert.equal(text[0], "GPT-6.3-Astra xhigh · ~/git-repos/sinh-x/tools/pa-platform · feature/PAP-456-ui · ↑3 ↓1 vs develop · ctx 32%");
  assert.match(text[1]!, /^analyst\/analyze · d-ba7503 · PAP-456 · 1\/4 · #1 › #3 Compare layouts · 2m 5s \/ est 8m {3,}C 8f \+126 -34 · L 3f \+42 -8 1u$/);
  for (const line of text) assert.ok(cellWidth(line) <= 120);
});

test("AC5: 56 cells use the narrow three-row layout and keep both Git totals", () => {
  const { layout, text } = lines(active, 56);
  assert.equal(layout.variant, "narrow");
  assert.deepEqual(text, [
    "GPT-6.3-Astra xhigh · …/pa-platform · …/PAP-456-ui",
    "↑3 ↓1 vs develop · C 8f +126 -34 · L 3f +42 -8 1u",
    "analyst/analyze · d-ba7503 · PAP-456 · 1/4 · 2m 5s",
  ]);
  for (const line of text) assert.ok(cellWidth(line) <= 56, line);
});

test("AC5/V6: growth keeps signed totals whole; two rows use the compact treatment", () => {
  const big = { ...active, git: { ...git, committed: { state: "ok" as const, files: 80, additions: 10234, deletions: 34 } } };
  const narrow = lines(big, 56).text;
  assert.ok(narrow.some(line => line.includes("C 80f +10234 -34")));
  const two = lines(big, 56, 2);
  assert.equal(two.layout.variant, "compact");
  assert.equal(two.text.length, 2);
  assert.match(two.text.join("\n"), /C80\+10234-34/);
  assert.match(two.text.join("\n"), /L3\+42-8 1u/);
  assert.match(two.text[1]!, /^analyst\/analyze d-ba7503 PAP-456 1\/4/);
  assert.equal(two.layout.overflow, false);
  for (const line of two.text) assert.ok(cellWidth(line) <= 56, line);
});

test("widening restores detail without changing values", () => {
  const narrow = lines(active, 56).text.join(" ");
  const wide = lines(active, 160).text.join(" ");
  for (const value of ["↑3 ↓1 vs develop", "C 8f +126 -34", "L 3f +42 -8 1u", "1/4", "PAP-456", "d-ba7503"]) {
    assert.ok(narrow.includes(value) && wide.includes(value), value);
  }
  assert.match(wide, /Compare layouts/);
});

test("AC1: before tasks and without a ticket the identity and empty message show from the first paint", () => {
  const empty: StatusDisplayInput = { ...active, git: { ...git, branch: "develop", comparison: { state: "ok", base: "develop", ahead: 0, behind: 0 },
    committed: { state: "ok", files: 0, additions: 0, deletions: 0 }, local: { state: "ok", files: 0, additions: 0, deletions: 0, untracked: 0, linesKnown: true } },
    identity: { state: "ok", team: "analyst", mode: "analyze", deployment: "d-123abc", ticket: { state: "none" } }, tasks: { state: "empty" } };
  const text = lines(empty, 56).text;
  assert.deepEqual(text.slice(1), ["↑0 ↓0 vs develop · C 0f · L clean", "analyst/analyze · d-123abc · <> · No task added yet"]);
  // Unknown ticket, unreadable list and hidden tasks are distinct from empty and none.
  const unknown = lines({ ...empty, identity: { ...empty.identity, ticket: { state: "unknown" } } as StatusDisplayInput["identity"], tasks: { state: "unavailable" } }, 120).text.join("\n");
  assert.match(unknown, /ticket \? · Tasks unavailable/);
  assert.doesNotMatch(unknown, /<>|No task added yet|0\/0/);
  const hidden = lines({ ...empty, tasks: { state: "hidden" } }, 120).text.join("\n");
  assert.doesNotMatch(hidden, /task/i);
});

test("AC3: comparison off omits divergence and C; unknown stays visible", () => {
  const off = lines({ ...active, git: { ...git, comparison: { state: "off" }, committed: undefined } }, 120).text.join("\n");
  assert.match(off, /comparison off/);
  assert.doesNotMatch(off, /↑|C \d/);
  assert.match(off, /L 3f \+42 -8 1u/);
  const unknown = lines({ ...active, git: { ...git, comparison: { state: "unknown", base: "develop" }, committed: { state: "unknown" } } }, 120).text.join("\n");
  assert.match(unknown, /↑\? ↓\? vs develop/);
  assert.match(unknown, /C \?/);
  const outside = lines({ ...active, git: { state: "not-git", comparison: { state: "unknown" } } }, 120).text.join("\n");
  assert.match(outside, /no git/);
  assert.match(outside, /analyst\/analyze · d-ba7503/);
});

test("AC7: model and effort stay adjacent; unknown effort is marked", () => {
  assert.match(lines({ ...active, model: { name: "Opus" } }, 120).text[0]!, /^Opus effort \? · /);
  assert.match(lines({ ...active, model: { name: "Opus", effort: "off" } }, 120).text[0]!, /^Opus off · /);
  assert.match(lines({ ...active, model: { name: "Haiku", effortUnsupported: true } }, 120).text[0]!, /^Haiku · /);
});

test("AC8/V6: hostile input cannot add rows, styles or controls", () => {
  const hostile: StatusDisplayInput = { ...active, cwd: "/tmp/\u001b[31mred\nrow", git: { ...git, branch: "x\u001b]8;;http://e\u0007y" },
    tasks: { state: "ok", completed: 0, total: 1, active: { id: 1, text: "evil\u001b[2J\r\nnext\u0007", elapsedMs: 1000 } } };
  for (const width of [undefined, 120, 56, 30]) {
    const layout = layoutStatusLine(hostile, { width });
    const plain = statusLayoutLines(layout, width);
    assert.ok(plain.length <= 3);
    for (const line of plain) assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f]/);
    for (const line of statusLayoutAnsi(layout, width)) {
      // Only our own SGR sequences, each reset before the next fragment.
      assert.doesNotMatch(line.replace(/\u001b\[(?:\d+)m/g, ""), /[\u0000-\u001f\u007f-\u009f]/);
      const codes = [...line.matchAll(/\u001b\[(\d+)m/g)].map(match => match[1]);
      for (let i = 0; i < codes.length; i += 2) assert.ok(codes[i] !== "0" && codes[i + 1] === "0", "each style is reset at once");
    }
  }
});

test("V6: plain and styled output carry the same text", () => {
  const layout = layoutStatusLine(active, { width: 120 });
  const plain = statusLayoutLines(layout, 120);
  assert.deepEqual(statusLayoutAnsi(layout, 120).map(line => line.replace(/\u001b\[\d+m/g, "")), plain);
});

test("V6: a viewport too small for required groups marks overflow instead of cutting values", () => {
  const { layout, text } = lines(active, 24, 2);
  assert.equal(layout.overflow, true);
  assert.match(text.join("\n"), /›/);
  assert.doesNotMatch(text.join("\n"), /\+12(?!6)|-3(?!4)/, "no number is cut mid-field");
});

test("three rows at 40 cells compact the groups before overflowing", () => {
  const { layout, text } = lines(active, 40);
  assert.equal(layout.overflow, false);
  assert.equal(text.length, 3);
  assert.match(text[1]!, /^↑3↓1:develop C8\+126-34 L3\+42-8 1u$/);
  for (const line of text) assert.ok(cellWidth(line) <= 40, line);
});

test("unknown width leaves the wide layout for host wrapping", () => {
  const { layout } = lines(active);
  assert.equal(layout.variant, "wide");
  assert.equal(layout.rows.length, 2);
});

test("wide glyphs count two cells", () => {
  assert.equal(cellWidth("界a"), 3);
  assert.equal(cellWidth("é"), 1);
});

test("a narrow line keeps the time of a Claude Code list that is not current, and never its count alone", () => {
  const since = "10:15 UTC";
  const input = (text: string, count = true): StatusDisplayInput => ({ ...active, identity: { state: "ok", team: "builder", mode: "manager", deployment: "d-182da6", ticket: { state: "ok", id: "PAP-470" } },
    tasks: { state: "notice", text, ...(count ? { completed: 3, total: 6 } : {}) } });
  const outdated = "PA no longer updates this task list. Last look " + since, unreadable = `PA cannot read Claude Code’s task list since ${since}. See the session`;
  for (const [text, short] of [[outdated, "Not updated since " + since], [unreadable, "Unreadable since " + since]] as const) {
    assert.ok(lines(input(text), 160).text.at(-1)!.includes("3/6 · " + text));
    for (let width = 30; width <= 160; width++) {
      const shown = lines(input(text), width).text.join("\n");
      for (const line of shown.split("\n")) assert.ok(cellWidth(line) <= width, line);
      assert.equal(shown.includes("3/6"), shown.includes(text) || shown.includes("3/6 · " + short), `${width}\n${shown}`);
      if (width >= 72) assert.ok(shown.includes(since), `${width}\n${shown}`);
    }
  }
  assert.match(lines(input("PA cannot read Claude Code’s task list. See the session", false), 80).text.at(-1)!, /PAP-470 · PA cannot read tasks$/);
});

test("snapshot mapping keeps empty, unavailable and verified-none distinct", () => {
  const env = { PA_DEPLOYMENT_ID: "d-abc123", PA_TEAM: "builder", PA_MODE: "manager" };
  const snapshot = initialContextSnapshot({ cwd: "/tmp" }, { env });
  assert.deepEqual(statusTasksFromSnapshot(snapshot, { available: true }), { state: "empty" });
  assert.deepEqual(statusTasksFromSnapshot(snapshot, { available: false }), { state: "unavailable" });
  assert.deepEqual(statusTasksFromSnapshot(snapshot, { hidden: true }), { state: "hidden" });
  assert.deepEqual(statusIdentityFromSnapshot(snapshot), { state: "ok", deployment: "d-abc123", team: "builder", mode: "manager", ticket: { state: "unknown" } });
  snapshot.deployment.projectionAvailable = true;
  assert.deepEqual(statusIdentityFromSnapshot(snapshot).state === "ok" && (statusIdentityFromSnapshot(snapshot) as { ticket: unknown }).ticket, { state: "none" });
});

test("emoji paths wrap at cell boundaries and clipping preserves complete graphemes", () => {
  for (const emoji of ["🚀", "👨‍👩‍👧", "🧑🏽‍💻", "🇻🇳", "1️⃣"]) {
    assert.equal(cellWidth(emoji), 2);
    assert.equal(cleanStatusText("A" + emoji + "BC", 4), "A" + emoji + "…");
    assert.equal(cleanStatusText("A" + emoji + "BC", 3), "A…");
  }
  assert.equal(cleanStatusText("a\u200db\u202ec"), "a b c");
  const view = { ...active, cwd: "/work/🚀🚀🚀🚀" };
  const width = cellWidth(lines(view).text[0]!);
  for (const limit of [width, width - 1, 56]) {
    for (const line of lines(view, limit).text) assert.ok(cellWidth(line) <= limit, line);
  }
});
