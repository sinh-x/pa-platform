import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import test from "node:test";

const ppa = process.env.PA_TEST_SELECTED_PPA_ROOT;
const selectedPi = process.env.PA_TEST_SELECTED_PI;
const extensionFile = path => ppa
  ? pathToFileURL(join(ppa, "share", "pa-platform", "packages", "pi-pa", "dist", "pi-extension", path)).href
  : new URL(`../../packages/pi-pa/dist/pi-extension/${path}`, import.meta.url).href;

// Run against the pinned production Pi bundle, not the extension SDK's renderer.
test("selected Pi formats the registered guarded Bash card and keeps timers per card", { skip: !selectedPi }, async t => {
  const cwd = process.cwd();
  const host = await import(pathToFileURL(join(selectedPi, "lib/node_modules/pi-monorepo/dist/bundle/index.js")).href);
  const { createPiSessionLifecycle, registerPiSessionModules } = await import(extensionFile("index.js"));
  const { registerLocalSourceToolsModule } = await import(extensionFile("local-source-tools.js"));
  const { localProgressResult } = await import(extensionFile("local-content-security.js"));
  const hostBash = host.createBashToolDefinition(cwd);
  const lifecycle = createPiSessionLifecycle(() => {});
  t.after(() => lifecycle.shutdown());
  function register(renderers) {
    const tools = [];
    registerPiSessionModules({ registerTool: tool => tools.push(tool) }, lifecycle, [registerLocalSourceToolsModule], undefined, renderers);
    assert.deepEqual(tools.map(tool => tool.name), ["read", "bash"]);
    return tools[1];
  }
  const legacy = register();
  const bash = register(hostBash); // A wider object must still project ONLY the two hooks.
  assert.equal(bash.renderCall, hostBash.renderCall);
  assert.equal(bash.renderResult, hostBash.renderResult);
  assert.notEqual(bash.execute, hostBash.execute);
  assert.equal(bash.description, legacy.description);
  assert.deepEqual(bash.parameters, legacy.parameters);
  assert.deepEqual(Object.keys(bash), Object.keys(legacy));
  for (const incomplete of [{ renderCall: hostBash.renderCall }, { renderResult: hostBash.renderResult }]) {
    const fallback = register(incomplete);
    for (const hook of ["renderCall", "renderResult"]) {
      assert.equal(typeof fallback[hook], "function");
      assert.notEqual(fallback[hook], hostBash[hook]);
    }
  }

  host.initTheme();
  const theme = { fg: (_color, text) => text, bold: text => text };
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const intervals = new Map();
  t.mock.method(globalThis, "setInterval", callback => {
    const timer = { unref() {} };
    intervals.set(timer, callback);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", timer => intervals.delete(timer));
  const lines = component => component.render(100).map(line => stripVTControlCharacters(line).trim());
  const input = { command: "printf inert", timeout: 1035 };
  function startCard() {
    const context = { cwd, args: input, state: {}, executionStarted: true, isError: false, invalidate() {} };
    function draw(isPartial, result, expanded = false) {
      const component = bash.renderResult(result, { expanded, isPartial }, theme, context);
      context.lastComponent = component;
      return lines(component);
    }
    assert.ok(lines(bash.renderCall(input, theme, context)).includes("$ printf inert (timeout 1035s)"));
    assert.ok(draw(true, localProgressResult()).some(line => line.includes("being checked")));
    return {
      elapsed(expected) { assert.ok(draw(true, localProgressResult()).includes(`Elapsed ${expected}`)); },
      finish(expected, durationMs, outcome = "success") {
        context.durationMs = durationMs;
        context.isError = outcome !== "success";
        const text = outcome === "success" ? "inert checked output" : `inert ${outcome}`;
        const final = { content: [{ type: "text", text }], details: undefined };
        for (const expanded of [false, true]) {
          const rendered = draw(false, final, expanded);
          assert.ok(rendered.includes(`Took ${expected}`), rendered.join("\n"));
          assert.ok(rendered.includes(text), rendered.join("\n"));
          assert.ok(!rendered.some(line => line.startsWith("Elapsed ")));
        }
      },
    };
  }

  const durations = [[59_000, "59.0s"], [59_999, "60.0s"], [60_000, "1m 0s"], [490_900, "8m 10s"], [3_600_000, "1h 0m 0s"]];
  for (const [ms, expected] of durations) {
    const card = startCard();
    now += ms;
    card.elapsed(expected);
    assert.equal(intervals.size, 1);
    card.finish(expected, ms);
    assert.equal(intervals.size, 0);
  }
  const first = startCard();
  now += 59_000;
  const second = startCard();
  now += 1_000;
  first.elapsed("1m 0s");
  second.elapsed("1.0s");
  assert.equal(intervals.size, 2);
  first.finish("8m 10s", 490_900, "error"); // Recorded time wins over live time.
  assert.equal(intervals.size, 1);
  second.finish("1.0s", undefined, "cancelled"); // Host fallback when duration is absent.
  assert.equal(intervals.size, 0);
});
