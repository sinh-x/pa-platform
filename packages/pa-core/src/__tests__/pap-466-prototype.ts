import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { selectHooks } from "../tracked-hooks/selection.js";
import { hookRules, type Host, type Launch } from "./fixtures/pap-466/expectations.js";

export const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export const bytes = (text: string) => Buffer.byteLength(text);
export const target = 16_384;
export const ceiling = 32_768;
export const opening = ["entry", "before-task", "before-page", "cycle-opening"] as const;
const phases = [...opening, "before-stage", "before-directed-attachment-change", "before-review-preparation", "before-organize", "before-record", "on-request"] as const;
export type Phase = typeof phases[number];
export type Duty = { id: string; phase: Phase; digest: string };
export type Read = Duty & { text: string; passive?: boolean; window?: "startup" | "later" };

export function containedRead(root: string, path: string): Buffer {
  assert.ok(path && !isAbsolute(path) && !/[\\\x00-\x1f\x7f]/.test(path)
    && path.split("/").every(part => part && part !== "." && part !== ".."), `Unsafe fixture locator: ${JSON.stringify(path)}`);
  const file = join(root, path);
  assert.equal(realpathSync(file), file, `Aliased fixture locator: ${path}`);
  assert.ok(lstatSync(file).isFile(), `Expected regular fixture source: ${path}`);
  return readFileSync(file);
}

export function verifySource(path: string, data: Uint8Array, digest: string): string {
  assert.equal(sha(data), digest, `Source drift: ${path}`);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  assert.ok(text.trim(), `Missing required source text: ${path}`);
  return text;
}

export function resolveMode<T extends { id: string }>(modes: readonly T[], defaultMode: string, requested?: string): T {
  const matches = modes.filter(mode => mode.id === (requested ?? defaultMode));
  assert.equal(matches.length, 1, `Missing or duplicate mode: ${requested ?? defaultMode}`);
  return matches[0]!;
}

type Rule = { launch: string; gate: string; holdHosts?: readonly string[]; excludeHosts?: readonly string[]; ticket?: boolean };
export function route(rule: Rule, host: Host, launch: Launch, input: { ticket: boolean; work: boolean; ownerInput: boolean }) {
  if (rule.launch !== "both" && rule.launch !== launch) return "excluded-launch";
  if (rule.excludeHosts?.includes(host)) return "excluded-host";
  if (rule.holdHosts?.includes(host)) return "held-owner";
  if (rule.ticket && !input.ticket) return "missing-ticket";
  if (launch === "headless" && !input.work) return "missing-original-work";
  if (rule.gate !== "ordinary-request" && !input.ownerInput) return "missing-owner-input";
  return "needs-paired-evidence";
}

/** V1 comparison. Feed the actual v2 selector; compare identities independently. */
export function compareHooks(host: Host, launch: Launch, catalog: Buffer) {
  const headless = launch === "headless";
  const requested = hookRules[host]
    .filter(([id]) => !headless || (id !== "context-view" && id !== "startup-observation"))
    .map(([id, adapter, provider]) => [`${host}.${id}`, adapter, provider ?? "pa"] as const);
  const expect = (lost: readonly string[], env: NodeJS.ProcessEnv = {}, unavailable: string[] = [], registrations?: Parameters<typeof selectHooks>[3], disabled: readonly string[] = []) => {
    const actual = selectHooks(host, headless, env, registrations ?? { catalog, unavailable: new Set(unavailable) });
    const expected = requested.filter(([id]) => !lost.includes(id) && !disabled.includes(id));
    assert.equal(actual.valid, true);
    assert.deepEqual([...actual.selected].map(([id, x]) => [id, x.adapter, x.provider]), expected);
    assert.deepEqual(actual.resources, [...new Set(expected.map(([, adapter]) => adapter))]);
    assert.deepEqual(actual.lost, lost);
    assert.equal(Boolean(actual.warning), lost.length > 0);
    return { groups: actual.resources, selected: expected, omitted: actual.lost, warnings: Number(Boolean(actual.warning)) };
  };
  const healthy = expect([]);
  const unbound = selectHooks(host, headless, {});
  assert.equal(unbound.valid, false);
  assert.deepEqual([...unbound.selected], []);
  assert.deepEqual(unbound.resources, []);
  assert.ok(unbound.warning);
  assert.deepEqual(unbound.lost, [...requested.map(([id]) => id), ...(host === "claudecode" ? ["/pa:context", "PA task tool default"] : [])]);
  const handlerMissing = expect([`${host}.tool-check`], {}, ["shared.tool-check"]);
  const piClaims = host === "pi" ? {
    equivalent: expect([], {}, [], { catalog, unavailable: new Set(), registrations: [{ id: "pi.utilities", feature: "pi.utilities" }] }),
    contested: expect(headless ? ["pi.utilities"] : ["pi.utilities", "pi.context-view"], {}, [], {
      catalog, unavailable: new Set(), registrations: [{ id: "pi.utilities", feature: "pi.launch-tracking" }],
    }),
  } : undefined;
  const optOut = expect([], { PA_RUN_CONTEXT: "0" }, [], undefined,
    requested.map(([id]) => id).filter(id => id.endsWith(".context-view") || id.endsWith(".startup-observation")));
  // Same call-site omission as tracked-run.ts when there is no ordered reader.
  const observedAdapter = selectHooks(host, headless, {}, { catalog, unavailable: new Set() });
  if (host === "claudecode") {
    assert.ok(observedAdapter.selected.delete("claudecode.accepted-task-events"));
    observedAdapter.causes.add("adapter");
  }
  const modeled = observedAdapter.disposition();
  const omitted = host === "claudecode" ? ["claudecode.accepted-task-events"] : [];
  assert.deepEqual(modeled.lost, omitted);
  const selected = requested.filter(([id]) => !omitted.includes(id));
  assert.deepEqual([...modeled.selected].map(([id, x]) => [id, x.adapter, x.provider]), selected);
  assert.equal(Boolean(modeled.warning), omitted.length === 1);
  if (omitted.length) assert.match(modeled.warning!, /accepted task updates/);
  return { healthy, handlerMissing, optOut, piClaims, unbound: { selected: [], omitted: unbound.lost, warnings: 1 },
    modeled: { selected, groups: modeled.resources, omitted, warnings: Number(Boolean(modeled.warning)) },
    native: host === "codex" ? { unbound: "no selection", bound: "no verified security registration, trust or denial", trustedControl: "not run; installation owner", verifiedDuties: 0 } : "not observed" };
}

export type FixtureSkill = { name: string; "inject-as": string };
export function selectedSkills(operating: readonly string[], groups: readonly string[], explicit: readonly FixtureSkill[]) {
  assert.ok(groups.every(group => group === "operating"), "Unknown skill group");
  const result = new Map<string, FixtureSkill>();
  for (const skill of [...(groups.includes("operating") ? operating.map(name => ({ name, "inject-as": "reference" })) : []), ...explicit]) {
    const previous = result.get(skill.name);
    assert.ok(!previous || previous["inject-as"] === skill["inject-as"], `Conflicting skill intent: ${skill.name}`);
    if (!previous) result.set(skill.name, skill);
  }
  return [...result.values()];
}

type FixtureResource = { trusted: boolean; required: boolean; adapter: string; replace: readonly string[]; disable?: boolean; dependsOn?: string };
export function authorityFixture(catalog: Record<string, FixtureResource>, defaults: readonly string[], change: { replace?: [string, string]; disable?: string }) {
  const selected = [...new Set(defaults)];
  let reason = "none";
  if (change.replace && change.disable) throw new Error("resource-conflict");
  if (change.replace) {
    const [from, to] = change.replace;
    const a = catalog[from], b = catalog[to];
    if (!selected.includes(from) || !a || !b || selected.includes(to)) throw new Error("resource-conflict");
    if (a.required || b.required || !a.replace.includes(to)) reason = "override-denied";
    else if (!b.trusted) reason = "untrusted-provider";
    else selected.splice(selected.indexOf(from), 1, to);
  }
  if (change.disable) {
    const r = catalog[change.disable];
    if (!r || !selected.includes(change.disable)) throw new Error("resource-conflict");
    if (r.required || !r.disable) reason = "override-denied";
    else selected.splice(selected.indexOf(change.disable), 1);
  }
  let effective = selected.filter(id => catalog[id]?.trusted);
  for (;;) {
    const next = effective.filter(id => !catalog[id]!.dependsOn || effective.includes(catalog[id]!.dependsOn!));
    if (effective.length === next.length) break;
    effective = next;
  }
  const held = selected.some(id => !effective.includes(id) && (!catalog[id] || catalog[id]!.required));
  return { selected: held ? [] : effective, reason: held ? "required-unavailable" : reason,
    groups: held ? [] : [...new Set(effective.map(id => catalog[id]!.adapter))] };
}

export function measure(startup: readonly { label: string; text: string; original?: boolean }[], original: string) {
  let usedOrigin = false;
  let generated = 0;
  const occurrences = startup.map(({ label, text, original: input }) => {
    if (input) {
      assert.ok(!usedOrigin && text === original, "Original payload must match exactly and occur at most once as original");
      usedOrigin = true;
    } else generated += bytes(text);
    return { label, bytes: bytes(text), original: !!input, sha256: sha(text) };
  });
  assert.ok(!original || usedOrigin, "Original payload missing from prototype");
  return { originalBytes: bytes(original), generated, occurrences,
    targetExcess: Math.max(0, generated - target), ceilingExcess: Math.max(0, generated - ceiling), admittedByBudget: generated <= ceiling };
}

/** A reference does not satisfy a duty. This checks the executed prototype trace
 * against the retained source identity and first-use boundary, not wall time. */
export function measureReads(expected: readonly Duty[], trace: readonly Read[]) {
  assert.equal(new Set(expected.map(r => r.id)).size, expected.length, "Duplicate required duty");
  const actual = trace.filter(read => !read.passive);
  assert.deepEqual(actual.map(r => r.id), expected.map(r => r.id), "Missing, duplicated or reordered required read");
  return actual.map((read, i) => {
    const want = expected[i]!;
    assert.ok(phases.includes(want.phase));
    assert.equal(read.phase, want.phase, `Wrong first use: ${read.id}`);
    const window = (opening as readonly string[]).includes(want.phase) ? "startup" : "later";
    if (window === "startup") assert.notEqual(read.window, "later", `Required opening read delayed: ${read.id}`);
    assert.equal(read.digest, want.digest);
    assert.equal(sha(read.text), want.digest, `Source drift at read: ${read.id}`);
    return { ...want, bytes: bytes(read.text), window: read.window ?? window };
  });
}

export function sharedParagraph(body: string, section: string, paragraph: number) {
  const parts = body.split(/^## /m).slice(1).filter(part => part.startsWith(`${section}\n`));
  assert.equal(parts.length, 1, "Missing or duplicate shared instruction section");
  const text = parts[0]!.slice(section.length + 1).trim().split(/\n\s*\n/)[paragraph - 1]!;
  assert.ok(text && body.indexOf(text) === body.lastIndexOf(text), "Missing or duplicate shared instruction paragraph");
  return text;
}

export function taskAdapt(text: string, host: Host) {
  const input = "the actually exposed `todo` tool";
  assert.ok(text.includes(input), "Missing expected task tool wording");
  return text.replace(input, {
    pi: input, claudecode: "the actually exposed task tool set (`TaskCreate` and `TaskUpdate`, or `TodoWrite` when available)",
    codex: "the admitted tracked task commands (`cxpa task`) where available",
  }[host]);
}
