import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { checkCapabilityConfig } from "./check-pa-capability-config.mjs";

const bytes = (value) => Buffer.from(value);
const hash = value => createHash("sha256").update(value).digest("hex");
const revision = "a".repeat(40), team = bytes("name: example\ndeploy_modes:\n  - id: read\n");
const skill = bytes("# Packaged but not selected\n");
const pin = { revision, teams: { example: { sha256: hash(team), modes: ["read"] } },
  globalSkills: { unselected: { sha256: hash(skill), selection: "not-selected" } } };
const fixture = ({ teamFiles = "example.yaml\n", skills = "unselected\n", teamBytes = team, skillBytes = skill } = {}) => (command, ...args) => {
  const path = args.at(-1);
  if (command === "ls-tree") return bytes(path.endsWith(":teams") ? teamFiles : skills);
  return path.endsWith(".yaml") ? teamBytes : skillBytes;
};

test("capability pin preserves explicit omission and rejects unaccounted selections", () => {
  checkCapabilityConfig(pin, revision, fixture());
  assert.throws(() => checkCapabilityConfig(pin, "b".repeat(40), fixture()), /revision differs/);
  assert.throws(() => checkCapabilityConfig(pin, revision, fixture({ teamFiles: "example.yaml\nnew.yaml\n" })), /team inventory/);
  assert.throws(() => checkCapabilityConfig(pin, revision, fixture({ skills: "unselected\nnew\n" })), /skill inventory/);
  assert.throws(() => checkCapabilityConfig(pin, revision, fixture({ teamBytes: Buffer.concat([team, bytes("  - id: unexpected\n")]) })), /selection changed/);
  assert.throws(() => checkCapabilityConfig(pin, revision, fixture({ skillBytes: bytes("# Changed skill\n") })), /skill definition changed/);
});
