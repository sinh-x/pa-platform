import assert from "node:assert/strict";
import { test } from "node:test";
import { LEGACY_GENERAL_NOTICE, resolveSessionKind, SessionDeclarationError } from "../deploy/session-kind.js";
import { parseTeamYamlContent } from "../yaml-parser.js";

const parse = (declaration = "", name = "helper", modeType = "interactive") => parseTeamYamlContent(`name: ${name}\ndefault_mode: assist\ndeploy_modes:\n  - id: assist\n    mode_type: ${modeType}\n${declaration}`);

test("declaration and required capabilities are parsed without filling omitted keys", () => {
  const team = parse("    session_kind: general\n    requires: [RC-ID, RC-PRIMER, RC-ID]");
  assert.equal(team.deploy_modes?.[0]?.session_kind, "general");
  assert.deepEqual(team.deploy_modes?.[0]?.requires, ["RC-ID", "RC-PRIMER"]);
  assert.equal(Object.hasOwn(parse().deploy_modes![0]!, "session_kind"), false);
  assert.equal(Object.hasOwn(parse().deploy_modes![0]!, "requires"), false);
});

test("invalid declarations fail with bounded configuration diagnostics", () => {
  for (const [declaration, expected] of [
    ["session_kind: free", /session_kind.*free/],
    ["requires: [RC-FOO]", /requires.*RC-FOO/],
    ["requires: RC-ID", /requires must be a list/],
    ["session_kind: null", /session_kind.*invalid/],
    ["session_kind: general\n    require_ticket: true", /cannot require a ticket/],
    ["session_kind: general\n    document_profile: pa-document-package\/v1", /cannot carry document_profile/],
    ["session_kind: general\n    capability_policy: {}", /cannot carry capability_policy/],
  ] as const) {
    assert.throws(() => parse(`    ${declaration}`), (error: unknown) => error instanceof SessionDeclarationError && expected.test(error.message) && error.message.length <= 2000);
  }
  assert.throws(() => parse("    session_kind: general", "helper", "work"), /requires mode_type: interactive/);
  assert.throws(() => parse('    session_kind: "untrusted\\u001b[30m private value"'), error => error instanceof Error && !error.message.includes("private value"));
});

test("fresh session kind comes from selection, resume kind from stored flags", () => {
  const declared = parse("    session_kind: general");
  const legacy = parse("", "rogue-one");
  const override = parse("    session_kind: managed", "rogue-one");
  const ordinary = parse();
  assert.deepEqual(resolveSessionKind(declared, declared.deploy_modes![0]), { kind: "general", source: "declared" });
  assert.deepEqual(resolveSessionKind(legacy, legacy.deploy_modes![0]), { kind: "general", source: "compatibility" });
  assert.deepEqual(resolveSessionKind(override, override.deploy_modes![0]), { kind: "managed", source: "declared" });
  assert.deepEqual(resolveSessionKind(ordinary, ordinary.deploy_modes![0]), { kind: "managed", source: "default" });
  assert.deepEqual(resolveSessionKind(declared, declared.deploy_modes![0], {}), { kind: "managed", source: "registry" });
  assert.deepEqual(resolveSessionKind(ordinary, undefined, { rogue_one: true }), { kind: "general", source: "registry" });
  assert.match(LEGACY_GENERAL_NOTICE, /^[^\n]+session_kind: general[^\n]*$/);
});
