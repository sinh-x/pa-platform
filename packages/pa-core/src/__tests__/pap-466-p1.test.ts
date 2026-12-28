import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hosts, launches, modeRules, pocketCatalog, selection } from "./fixtures/pap-466/expectations.js";
import { authorityFixture, bytes, containedRead, measure, measureReads, resolveMode, route, selectedSkills, sha, sharedParagraph, taskAdapt, verifySource, type Read } from "./pap-466-prototype.js";

test("V1: complete independent 84-cell ledger, with exact restrictions and prerequisite failures", () => {
  const cells = Object.entries(modeRules).flatMap(([id, rule]) => hosts.flatMap(host => launches.map(launch => ({
    id, host, launch, state: route(rule, host, launch, { ticket: true, work: true, ownerInput: true }),
  }))));
  assert.equal(cells.length, 84);
  assert.equal(cells.filter(r => r.state === "needs-paired-evidence").length, 47);
  assert.deepEqual(cells.filter(r => r.state === "held-owner").map(r => [r.id, r.host, r.launch]), [
    ["builder/implement", "codex", "interactive"], ["builder/implement", "codex", "headless"],
  ]);
  assert.deepEqual(cells.filter(r => r.state === "excluded-host").map(r => [r.id, r.host, r.launch]), [
    ["reviewer/analysis", "codex", "headless"], ["reviewer/development", "codex", "headless"],
  ]);
  const missing = { ticket: false, work: false, ownerInput: false };
  assert.equal(route(modeRules["reviewer/analysis"], "pi", "headless", missing), "missing-ticket");
  assert.equal(route(modeRules["reviewer/analysis"], "pi", "headless", { ...missing, ticket: true }), "missing-original-work");
  assert.equal(route(modeRules["reviewer/analysis"], "pi", "headless", { ...missing, ticket: true, work: true }), "missing-owner-input");
  assert.equal(route(modeRules["reviewer/analysis"], "pi", "interactive", missing), "excluded-launch");
  assert.equal(route(modeRules["reviewer/express"], "claudecode", "headless", missing), "excluded-launch");
  assert.equal(route(modeRules["rollout/rollout"], "codex", "headless", missing), "excluded-launch");
  assert.equal(route(modeRules["coordinator/goal-run"], "pi", "interactive", missing), "missing-owner-input");
  assert.equal(route(modeRules["rogue-one/rogue-one"], "pi", "interactive", missing), "needs-paired-evidence");
});

test("V1: an unseen fixture team uses its declared default, not its name or array position", () => {
  const team = { name: "not-a-real-team", default: "second", modes: [{ id: "first" }, { id: "second" }] };
  assert.equal(resolveMode(team.modes, team.default), team.modes[1]);
  assert.equal(resolveMode(team.modes, team.default, "first"), team.modes[0]);
  assert.throws(() => resolveMode(team.modes, "not-declared"), /Missing or duplicate mode/);
  assert.throws(() => resolveMode([...team.modes, { id: "second" }], team.default), /Missing or duplicate mode/);
  const fixtureRule = { gate: "ordinary-request", launch: "both" };
  for (const host of hosts) for (const launch of launches) {
    assert.equal(route(fixtureRule, host, launch, { ticket: true, work: true, ownerInput: true }), "needs-paired-evidence");
  }
});

test("V1: empty, explicit and operating skill references are distinct from mandatory guidance", () => {
  const profile = ["first", "second"];
  assert.deepEqual(selectedSkills(profile, [], []), []);
  assert.deepEqual(selectedSkills(profile, [], [{ name: "extra", "inject-as": "inline" }]), [{ name: "extra", "inject-as": "inline" }]);
  assert.deepEqual(selectedSkills(profile, ["operating"], [{ name: "second", "inject-as": "reference" }, { name: "extra", "inject-as": "inline" }]), [
    { name: "first", "inject-as": "reference" }, { name: "second", "inject-as": "reference" }, { name: "extra", "inject-as": "inline" },
  ]);
  assert.throws(() => selectedSkills(profile, ["operating"], [{ name: "second", "inject-as": "inline" }]), /Conflicting skill intent/);
  assert.deepEqual(selection, ["shared-task-duty", "tracked-hook-policy", "ticket-guidance"]);
});

test("V1: changing only replacement authority selects B, not just trusting B", () => {
  const defaults = ["A", "policy", "display"];
  const request = { replace: ["A", "B"] as [string, string] };
  const group = ["fixture@1", "native-owner"];
  const authorized = { ...pocketCatalog, A: { ...pocketCatalog.A, replace: ["B"] } };
  assert.deepEqual(authorityFixture(pocketCatalog, defaults, request), { selected: defaults, reason: "override-denied", groups: group });
  assert.deepEqual(authorityFixture(authorized, defaults, request), { selected: ["B", "policy", "display"], reason: "none", groups: group });
  assert.deepEqual(authorityFixture({ ...authorized, B: { ...authorized.B, trusted: false } }, defaults, request), { selected: defaults, reason: "untrusted-provider", groups: group });
  assert.deepEqual(authorityFixture(pocketCatalog, defaults, { disable: "policy" }), { selected: defaults, reason: "override-denied", groups: group });
  assert.deepEqual(authorityFixture(pocketCatalog, [...defaults, "A"], { disable: "display" }), { selected: ["A", "policy"], reason: "none", groups: group });
  assert.throws(() => authorityFixture(authorized, [...defaults, "B"], request), /resource-conflict/);
  assert.deepEqual(authorityFixture({ ...pocketCatalog, policy: { ...pocketCatalog.policy, trusted: false } }, defaults, {}),
    { selected: [], reason: "required-unavailable", groups: [] });
  assert.deepEqual(authorityFixture({ ...pocketCatalog, A: { ...pocketCatalog.A, trusted: false }, display: { ...pocketCatalog.display, dependsOn: "A" } }, defaults, {}),
    { selected: ["policy"], reason: "none", groups: ["native-owner"] });
});

test("V5: UTF-8 budget boundaries exclude exactly one original and count repeats, reads and wrappers", () => {
  const original = "界".repeat(6_000);
  for (const n of [16_384, 16_385, 32_768, 32_769]) {
    const text = "界".repeat(Math.floor(n / 3)) + "x".repeat(n % 3);
    assert.equal(bytes(text), n);
    const result = measure([{ label: "original", text: original, original: true }, { label: "long generated line", text }], original);
    assert.equal(result.originalBytes, 18_000);
    assert.equal(result.generated, n);
    assert.equal(result.targetExcess, Math.max(0, n - 16_384));
    assert.equal(result.ceilingExcess, Math.max(0, n - 32_768));
    assert.equal(result.admittedByBudget, n <= 32_768);
  }
  const obj = { label: "original", text: original, original: true };
  const result = measure([obj, { label: "repeated", text: original }, { label: "wrapper", text: "start\n" }, { label: "opening read", text: "参" }], original);
  assert.equal(result.generated, 18_009);
  assert.throws(() => measure([obj, obj], original), /at most once/);
  assert.throws(() => measure([], original), /missing/);
});

const ordered: Read[] = [
  { id: "role", phase: "entry", text: "Full role with stop rule.", digest: sha("Full role with stop rule.") },
  { id: "task", phase: "before-task", text: "Task first.", digest: sha("Task first.") },
  { id: "page", phase: "before-page", text: "Page first.", digest: sha("Page first.") },
  { id: "binding", phase: "cycle-opening", text: "Verify exact producer before subject read.", digest: sha("Verify exact producer before subject read.") },
  { id: "stage", phase: "before-stage", text: "Stage-specific work.", digest: sha("Stage-specific work.") },
];
test("V5: reference, suppression, duplicates, early/late reads and shortened sources cannot fake delivery", () => {
  assert.deepEqual(measureReads(ordered, ordered).map(r => r.window), ["startup", "startup", "startup", "startup", "later"]);
  for (const duty of ordered) {
    assert.throws(() => measureReads(ordered, ordered.filter(r => r !== duty)), /Missing, duplicated or reordered/);
    assert.throws(() => measureReads(ordered, ordered.map(r => r === duty ? { ...r, passive: true } : r)), /required read/);
  }
  assert.throws(() => measureReads(ordered, [...ordered, ordered[0]!]), /required read/);
  assert.throws(() => measureReads([...ordered, ordered[0]!], ordered), /Duplicate required duty/);
  assert.throws(() => measureReads(ordered, [...ordered].reverse()), /reordered/);
  assert.throws(() => measureReads(ordered, [{ ...ordered[0]!, text: "Full role." }, ...ordered.slice(1)]), /Source drift/);
  assert.throws(() => measureReads(ordered, [{ ...ordered[0]!, window: "later" }, ...ordered.slice(1)]), /opening read delayed/);
  assert.throws(() => measureReads(ordered, [ordered[0]!, { ...ordered[1]!, phase: "before-page" }, ...ordered.slice(2)]), /Wrong first use/);
  assert.throws(() => measureReads(ordered, [ordered[0]!, { ...ordered[1]!, phase: "entry" }, ...ordered.slice(2)]), /Wrong first use/);
  assert.equal(measureReads(ordered, [...ordered.slice(0, -1), { ...ordered.at(-1)!, window: "startup" }]).at(-1)?.window, "startup");
});

test("V5: exact source identity blocks stale bytes and unrelated substitutes", () => {
  const root = mkdtempSync(join(tmpdir(), "pap-466-sources-"));
  try {
    chmodSync(root, 0o700);
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "guide.md"), "whole");
    writeFileSync(join(root, "substitute.md"), "whole");
    symlinkSync("../substitute.md", join(root, "docs", "alias.md"));
    const path = "docs/guide.md";
    assert.equal(verifySource(path, containedRead(root, path), sha("whole")), "whole");
    for (const bad of ["docs/../substitute.md", "/substitute.md", "docs\\guide.md", "docs//guide.md"]) {
      assert.throws(() => containedRead(root, bad), /Unsafe fixture locator/);
    }
    assert.throws(() => containedRead(root, "docs/alias.md"), /Aliased fixture locator/);
    assert.throws(() => containedRead(root, "docs/missing.md"), /ENOENT/);
    writeFileSync(join(root, path), "short");
    assert.throws(() => verifySource(path, containedRead(root, path), sha("whole")), /Source drift/);
    assert.throws(() => verifySource(path, Buffer.from(" "), sha(" ")), /Missing required source/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("V5: preserve the shared paragraph and adapt just the tool phrase", () => {
  const para = "Use the actually exposed `todo` tool. Keep policy independent.";
  const doc = `## Shared\n\n${para}\n\nLater details.\n\n## Other\n\nOther details.\n`;
  assert.equal(sharedParagraph(doc, "Shared", 1), para);
  assert.equal(taskAdapt(para, "pi"), para);
  assert.match(taskAdapt(para, "claudecode"), /`TaskCreate` and `TaskUpdate`/);
  assert.equal(taskAdapt(para, "codex"), "Use the admitted tracked task commands (`cxpa task`) where available. Keep policy independent.");
  assert.throws(() => sharedParagraph(doc, "Missing", 1), /Missing or duplicate/);
  assert.throws(() => sharedParagraph(doc + "\n## Shared\n\nOther.\n", "Shared", 1), /Missing or duplicate/);
});
