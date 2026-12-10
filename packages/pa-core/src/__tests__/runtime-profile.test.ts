import assert from "node:assert/strict";
import { test } from "node:test";
import { assertRuntimeCapabilities, missingRuntimeCapabilities, RuntimeCapabilityError } from "../deploy/runtime-profile.js";

test("only native and emulated tiers meet runtime requirements", () => {
  assert.deepEqual(missingRuntimeCapabilities("claudecode", ["RC-HEADLESS", "RC-TOOLS", "RC-ID", "RC-COMPLETE"]), ["RC-HEADLESS", "RC-TOOLS"]);
  assert.deepEqual(missingRuntimeCapabilities("pi", ["RC-HEADLESS", "RC-TOOLS"]), []);
  for (const runtime of ["pi", "claudecode"] as const) assert.doesNotThrow(() => assertRuntimeCapabilities(runtime));
});

test("capability refusal lists each missing ID and available runtime in one envelope", () => {
  assert.throws(() => assertRuntimeCapabilities("claudecode", ["RC-HEADLESS", "RC-TOOLS", "RC-RESUME"]), (error: unknown) => {
    assert.ok(error instanceof RuntimeCapabilityError);
    assert.match(error.message, /^Deployment not started:/);
    assert.match(error.message, /RC-HEADLESS is unsupported; provided by Pi/);
    assert.match(error.message, /RC-TOOLS is degraded; provided by Pi/);
    assert.match(error.message, /RC-RESUME is unsupported; neither runtime provides it/);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(error.message.split(`${label}:`).length, 2);
    assert.ok(error.message.length <= 2000);
    return true;
  });
});
