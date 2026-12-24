import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

test("D02 comparison files match the four independent V12 pins", () => {
  const pins = {
    "hooks/default-selection.json": "7bec40d20d52761e05e0426ae7a90c6d11d01892b4dcce57b5254f84e24822a9",
    "docs/contracts/tracked-tool-safety/examples.json": "834058032f250925fcb214b583d4ce3219bc4154334f6ce7aa5c851845da86c2",
    "docs/contracts/tracked-tool-safety/interface.schema.json": "e6ee66a1c141b42db2132540549133b0a81589a8fbcec5ada86c5ab651d459d4",
    "contracts/hook-selection-v2.schema.json": "ea2fc8375eeebb94ceaeda18f03166c17b08ebaf18f173a136c6d8c3da5aa8b3"
  };
  for (const [path, digest] of Object.entries(pins)) {
    const bytes = readFileSync(new URL("../../../../tests/fixtures/pap-463/" + path, import.meta.url));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, path);
  }
});

import { selectHooks, type HookInputs } from "../tracked-hooks/selection.js";

const catalog = readFileSync(new URL("../../../../tests/fixtures/pap-463/hooks/default-selection.json", import.meta.url));
const healthy: HookInputs = { catalog, unavailable: new Set() };

test("v2 selects one provider per duty and groups bridges only after conflict and dependency pruning", () => {
  for (const [runtime, counts] of [["pi", [4, 3]], ["claudecode", [4, 3]], ["codex", [3, 1]]] as const) {
    for (const headless of [false, true]) {
      const env = { PA_RUN_SESSION_START: "1" };
      const route = selectHooks(runtime, headless, env, healthy);
      assert.equal(route.selected.size, counts[Number(headless)]);
      assert.equal(route.warning, undefined);
      assert.equal(route.selected.get(`${runtime}.tool-check`)?.provider, "shared.tool-check");
      assert.equal(route.resources.length, runtime === "codex" && !headless ? 3 : headless && runtime !== "pi" ? 1 : 2);
      for (const input of [undefined, { ...healthy, catalog: Buffer.from('{"scope":1,"scope":2}') }]) {
        const lost = selectHooks(runtime, headless, env, input);
        assert.equal(lost.selected.size, 0);
        assert.match(lost.warning!, /protection is unavailable/);
        if (headless) assert.doesNotMatch(lost.warning!, /context-view|startup-observation/);
      }
      const missing = selectHooks(runtime, headless, env, { ...healthy, unavailable: new Set(["shared.tool-check"]) });
      assert.equal(missing.selected.size, route.selected.size - 1);
    }
  }
});

test("Pi registration collisions are order independent and precede switches", () => {
  const extra = [{ id: "pi.legacy", feature: "pi.utilities" }, { id: "pi.legacy", feature: "pi.context-view" }] as const;
  const disputed = { id: "pi.utilities", feature: "pi.launch-tracking" } as const;
  const equivalent = { id: "pi.tool-check", feature: "pi.tool-check" } as const;
  for (const registrations of [extra, [...extra].reverse(), [extra[1], equivalent, extra[0]]]) {
    const result = selectHooks("pi", false, {}, { ...healthy, registrations });
    assert.equal(result.selected.size, 4);
    assert.match(result.warning!, /extra registrations/);
    assert.doesNotMatch(result.warning!, /pi.legacy|protection/);
  }
  const disputedRoute = selectHooks("pi", false, {}, { ...healthy, registrations: [disputed] });
  assert.deepEqual([...disputedRoute.selected.keys()], ["pi.launch-tracking", "pi.tool-check"]);
  assert.match(disputedRoute.warning!, /PA adapter/);
  assert.ok(selectHooks("pi", false, { PA_RUN_UTILITIES: "0" }, { ...healthy, registrations: [disputed] }).warning);
  const project = { ...healthy, project: [disputed] };
  for (const input of [project, { ...healthy, registrations: [equivalent, equivalent] }, healthy]) {
    const result = selectHooks("pi", false, {}, input);
    assert.equal(result.selected.size, 4);
    assert.equal(result.warning, undefined);
  }
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bindHooks, checkedContext, type ReleaseLease } from "../tracked-hooks/release.js";

test("an independent owner pins a release across upgrades and rejects drift before import", t => {
  const root = mkdtempSync(join(tmpdir(), "pa-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "hooks/shared/tool-check"), { recursive: true });
  const pins: Record<string, string> = {};
  const pin = (name: string, bytes: Buffer) => {
    writeFileSync(join(root, name), bytes);
    pins[name] = createHash("sha256").update(bytes).digest("hex");
  };
  pin("hooks/default-selection.json", catalog);
  for (const name of ["index", "patch", "paths", "rules", "shell"]) {
    pin("hooks/shared/tool-check/" + name + ".mjs", Buffer.from("throw Error('unexpected import')"));
  }
  let eligible = true, disposed = 0;
  const owner = (): ReleaseLease => ({ root, pins, generation: "one", unavailable: new Set(),
    eligible: () => eligible, dispose() { disposed++; } });
  const first = bindHooks("pi", false, {}, true, owner);
  assert.equal(first.hooks.warning, undefined);
  assert.equal(checkedContext(first.binding!).options.runtime, "pi");
  writeFileSync(join(root, "hooks/shared/tool-check/rules.mjs"), "changed");
  assert.throws(() => checkedContext(first.binding!));
  const next = bindHooks("pi", false, {}, false, owner);
  assert.deepEqual(next.hooks.lost, ["pi.tool-check"]);
  next.lease?.dispose();
  eligible = false;
  assert.equal(first.lease?.eligible(), false);
  assert.equal(bindHooks("pi", false, {}, false, owner).hooks.selected.size, 0);
  first.lease?.dispose();
  assert.equal(disposed, 3);
});

import { launchMembership, type RuntimePeer } from "../tracked-hooks/membership.js";

test("membership needs a live authenticated role, generation, checkout and process birth", () => {
  const runtime = { pid: 123, bootId: "boot", startTimeTicks: "1" };
  const channel = {};
  const peer: RuntimePeer = { channel, role: "hook", process: runtime, runtime, generation: "L", checkout: process.cwd() };
  let authentication = peer;
  let current = runtime;
  const owner = launchMembership("L", process.cwd(), runtime, () => authentication, () => current);
  assert.equal(owner.attach({}, "hook"), undefined);
  assert.equal(owner.attach(channel, "tasks"), undefined);
  const first = owner.attach(channel, "hook")!;
  assert.ok(first.valid());
  for (const change of [{ generation: "M" }, { checkout: "/" }, { runtime: { ...runtime, pid: 456 } }]) {
    authentication = { ...peer, ...change };
    assert.equal(first.valid(), false);
  }
  authentication = peer;
  current = { ...runtime, startTimeTicks: "2" };
  assert.equal(first.valid(), false);
  current = runtime;
  first.dispose();
  const second = owner.attach(channel, "hook")!;
  first.dispose();
  assert.ok(second.valid() && !first.valid());
  owner.dispose();
  assert.equal(second.valid(), false);
  assert.equal(owner.attach(channel, "hook"), undefined);
});

test("conflict warnings distinguish the adapter, installation and unknown owner without copying claims", () => {
  const disputed = selectHooks("pi", false, {}, { ...healthy,
    registrations: [{ id: "pi.tool-check", feature: "pi.launch-tracking" }] });
  assert.match(disputed.warning!, /same ID.*PA tool protection is unavailable.*PA adapter/);
  assert.deepEqual(disputed.lost, ["pi.tool-check"]);
  assert.ok(disputed.selected.has("pi.launch-tracking"));
  assert.equal(selectHooks("pi", false, {}, healthy).warning, undefined);
  for (const size of [2000, 2001]) {
    const secret = "private\x1b\n" + "x".repeat(size);
    const unknown = bindHooks("pi", false, {}, false, () => { throw Error(secret); });
    assert.match(unknown.hooks.warning!, /PA integration/);
    assert.doesNotMatch(unknown.hooks.warning!, /private|\x1b|\n/);
    assert.ok(unknown.hooks.warning!.length <= 2000);
  }
  assert.match(bindHooks("pi", false, {}, false).hooks.warning!, /PAPC installation/);
  const broken = selectHooks("claudecode", false, {}, { ...healthy, unavailable: new Set(["claudecode.tracking-bridge@1"]) });
  assert.deepEqual([...broken.selected.keys()], ["claudecode.context-view"]);
});

import { startFailure } from "../tracked-hooks/start.js";

test("launch failures use one plain, bounded remedy with no untrusted reference", () => {
  for (const cause of ["reservation", "preparation", "unconfirmed", "binding"] as const) {
    for (const length of [2000, 2001]) {
      const text = startFailure("private\n\x1b" + "x".repeat(length), cause);
      assert.ok(text.length <= 2000);
      assert.doesNotMatch(text, /private\n|\x1b|pa status/);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action", "Impact", "Actor", "Approval", "Prerequisite"]) {
        assert.equal(text.split(label + ":").length, 2);
      }
    }
  }
});
