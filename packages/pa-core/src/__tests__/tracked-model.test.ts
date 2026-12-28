import assert from "node:assert/strict";
import test from "node:test";
import { modelCandidates, resolveTrackedModel } from "../deploy/tracked-model.js";
import { parseTeamYamlContent } from "../yaml-parser.js";
import type { RuntimeName } from "../types.js";

const external = {
  defaults: { pi_model: "anthropic/global", claudecode_model: "claude-global" },
  model_aliases: { pi: { deepseek: { fast: "ds", flash: "ds-lite" }, "openai-codex": { fast: "gpt" } }, claudecode: { anthropic: { fast: "sonnet" } } },
};
const config = { local: {}, external };
const request = { passthrough: [] };
const team = parseTeamYamlContent(`name: analyst
pi_model: deepseek/team
claudecode_model: claude-team
deploy_modes:
  - id: analyze
    provider: openai
    model: openai/gpt-6.2-astra
    claudecode_model: claude-fable-5-2
`, "tracked");
const mode = team.deploy_modes![0]!;

test("runtime-specific fields at every scope; legacy pair maps only at a mode", () => {
  for (const [runtime, models] of [["pi", ["gpt-6.2-astra", "team", "global"]], ["claudecode", ["claude-fable-5-2", "claude-team", "claude-global"]]] as const) {
    assert.equal(resolveTrackedModel(runtime, request, team, mode, config).model, models[0]);
    assert.equal(resolveTrackedModel(runtime, request, team, undefined, config).model, models[1]);
    assert.equal(resolveTrackedModel(runtime, request, undefined, undefined, config).model, models[2]);
    assert.equal(resolveTrackedModel(runtime, request, team, mode, config).source, "mode");
    assert.equal(resolveTrackedModel(runtime, request, team, undefined, config).source, "team");
    assert.equal(resolveTrackedModel(runtime, request, undefined, undefined, config).source, "external defaults");
    assert.equal(resolveTrackedModel(runtime, request, undefined, undefined, { local: external, external }).source, "local defaults");
  }
  assert.equal(resolveTrackedModel("pi", request, team, mode, config).provider, "openai-codex");
  assert.deepEqual(resolveTrackedModel("pi", request, team, { ...mode, pi_model: "openai/native" }, config), { provider: "openai", model: "native", source: "mode" });
  const local = { defaults: { pi: { provider: "deepseek", model: "local" } } };
  assert.equal(resolveTrackedModel("pi", request, undefined, undefined, { local, external }).model, "local");
  assert.equal(resolveTrackedModel("pi", request, undefined, undefined, { local: { defaults: { ...local.defaults, pi_model: "openai/dedicated" } }, external }).model, "dedicated");
  assert.throws(() => resolveTrackedModel("pi", request, undefined, undefined, { local: { defaults: { pi: { provider: "openai", model: "anthropic/conflict" } } }, external }));
  assert.equal(resolveTrackedModel("claudecode", request, undefined, undefined, { local, external }).model, "claude-global");
  assert.deepEqual(resolveTrackedModel("pi", request, undefined, undefined, { local: {}, external: {} }), { source: "native default" });
});

test("all completion tokens resolve to their displayed native choice, including collisions", () => {
  for (const runtime of ["pi", "claudecode"] as RuntimeName[]) {
    for (const provider of runtime === "pi" ? [undefined, "deepseek", "openai-codex"] : [undefined]) {
      const choices = modelCandidates(config, runtime, provider);
      assert.ok(choices.length);
      for (const line of choices) {
        const [alias, description] = line.split("\t");
        const [p, model] = description!.split(": ");
        const intent = resolveTrackedModel(runtime, { ...request, provider, model: alias }, team, mode, config);
        assert.equal(intent.model, model);
        assert.equal(intent.provider, runtime === "pi" ? p : undefined);
        assert.equal(intent.source, "PA --model");
      }
    }
  }
  const pick = (runtime: RuntimeName, model: string, provider?: string) => resolveTrackedModel(runtime, { ...request, model, provider }, team, mode, config);
  assert.throws(() => pick("pi", "fast"), /more than one provider/);
  assert.throws(() => pick("pi", "openai-codex/fast", "deepseek"), /different provider/);
  assert.throws(() => pick("claudecode", "deepseek/fast"), /different provider/);
  assert.deepEqual(pick("claudecode", "opus[1m]"), { model: "opus[1m]", source: "PA --model" });
  assert.deepEqual(resolveTrackedModel("pi", { ...request, provider: "custom" }, team, mode, config), { provider: "custom", source: "PA --provider" });
});

test("native selectors suppress PA defaults, but option values and literals do not", () => {
  for (const [runtime, args] of [["pi", ["--models", "native"]], ["pi", ["--provider", "native"]], ["claudecode", ["--model=opus"]]] as const) {
    assert.deepEqual(resolveTrackedModel(runtime, { passthrough: args }, team, mode, config), { nativeSelector: true, source: "native selector" });
    assert.throws(() => resolveTrackedModel(runtime, { passthrough: args, model: "fast" }, team, mode, config), /both PA and native/);
  }
  for (const passthrough of [["--system-prompt", "--model"], ["--", "--model"], ["--thinking", "low"]]) {
    assert.equal(resolveTrackedModel("pi", { passthrough }, team, mode, config).model, "gpt-6.2-astra");
  }
});

test("selected invalid values fail; unrelated or shadowed model choices do not block launch", () => {
  const bad = { external, local: { defaults: { pi: { model: "partial" } } } };
  assert.throws(() => resolveTrackedModel("pi", request, undefined, undefined, bad), /incomplete or invalid/);
  assert.throws(() => resolveTrackedModel("pi", request, team, { ...mode, pi_model: "unqualified" }, bad));
  assert.equal(resolveTrackedModel("pi", { ...request, model: "flash" }, undefined, undefined, bad).model, "ds-lite");
  assert.equal(resolveTrackedModel("claudecode", request, undefined, undefined, bad).model, "claude-global");
  assert.throws(() => modelCandidates({ external: {}, local: { model_aliases: { pi: { deepseek: { fast: "unsafe\ntext" } } } } }, "pi"));
  const text = 'name: invalid\ndeploy_modes: [{id: analyze, provider: openai, claudecode_model: null}]';
  assert.throws(() => parseTeamYamlContent(text)); // managed validation is unchanged
  const parsed = parseTeamYamlContent(text, "tracked");
  for (const runtime of ["pi", "claudecode"] as const) {
    assert.throws(() => resolveTrackedModel(runtime, request, parsed, parsed.deploy_modes![0], config));
    assert.equal(resolveTrackedModel(runtime, { ...request, model: "custom" }, parsed, parsed.deploy_modes![0], config).model, "custom");
  }
});

test("Codex resolves its own model without inferring the Pi provider", () => {
  const t = parseTeamYamlContent("name: analyst\ncodex_model: team\ndeploy_modes:\n  - id: analyze\n    codex_model: mode\n", "tracked");
  const external = { defaults: { codex_model: "external" }, model_aliases: { codex: { openai: { fast: "native" } } } };
  const cfg = { local: { defaults: { codex_model: "local" } }, external };
  assert.deepEqual(resolveTrackedModel("codex", request, team, mode, config), { source: "Codex default" });
  assert.equal(resolveTrackedModel("codex", request, t, t.deploy_modes![0], cfg).model, "mode");
  assert.equal(resolveTrackedModel("codex", request, t, undefined, cfg).model, "team");
  assert.equal(resolveTrackedModel("codex", request, undefined, undefined, cfg).model, "local");
  assert.equal(resolveTrackedModel("codex", request, undefined, undefined, { local: {}, external }).model, "external");
  assert.deepEqual(modelCandidates(cfg, "codex"), ["fast\topenai: native"]);
  assert.deepEqual(resolveTrackedModel("codex", { ...request, model: "fast" }, t, mode, cfg), { model: "native", source: "PA --model" });
  assert.throws(() => resolveTrackedModel("codex", request, { ...t, codex_model: "two words" }, undefined, cfg));
});
