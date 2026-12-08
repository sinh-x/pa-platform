import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonWorkflowError } from "@pa-platform/pa-core";
import { readManagerPhaseRoster } from "../builder-manager-phase.js";

const scope = Object.freeze({ files: Object.freeze(["src/a.ts"]), newPaths: Object.freeze([] as string[]), directories: Object.freeze([] as string[]),
  requirements: Object.freeze(["FR-01"]), acceptanceCriteria: Object.freeze(["AC-01"]), checks: Object.freeze(["display-phase"]) });
const phase = (id = "phase-one", extra: Record<string, unknown> = {}) => ({ phaseId: id, paths: ["src/a.ts"], criteria: ["FR-01"], checks: ["display-phase"], ...extra });
const doc = (roster: unknown, before = "# Requirements\n\n", after = "\n## After\n") => Buffer.from(`${before}\`\`\`pa-builder-manager-phases\n${JSON.stringify(roster)}\n\`\`\`${after}`);
const valid = { schemaVersion: "pa-builder-manager-phases/v1", phases: [phase(), phase("phase-two", { criteria: ["AC-01"] })] };
const blocked = (requirements: Uint8Array, gate = "manager-phase-roster") => assert.throws(() => readManagerPhaseRoster(requirements, scope), error => {
  assert.ok(error instanceof JsonWorkflowError, `unexpected error: ${String(error)}`);
  assert.ok([gate, "builder-phase-assignment", "builder-phase-approved-scope"].includes(error.gateId), error.gateId);
  assert.equal(error.message.includes(JSON.stringify(requirements).slice(0, 40)), false, "no evidence bytes echoed");
  return true;
});

test("approved roster is ordered, frozen and bounded by approved scope", () => {
  const roster = readManagerPhaseRoster(doc(valid), scope);
  assert.deepEqual(roster.map(row => row.phaseId), ["phase-one", "phase-two"]);
  assert.equal(Object.isFrozen(roster), true);
  assert.equal(Object.isFrozen(roster[0]!.paths), true);
  assert.deepEqual(readManagerPhaseRoster(doc(valid, "", "\r\n"), scope).map(row => row.phaseId), ["phase-one", "phase-two"]);
});

test("ambiguous, quoted, nested, duplicate and unclosed roster blocks stay blocked", () => {
  blocked(doc(valid, "Example:\n\n```markdown\n"));
  blocked(Buffer.from(`${doc(valid).toString("utf8")}\n${doc(valid, "", "").toString("utf8")}`));
  blocked(Buffer.from("# Requirements\n\nSee ```pa-builder-manager-phases for format.\n"));
  blocked(Buffer.from("# Requirements\n\n```pa-builder-manager-phases\n{\"schemaVersion\":\"pa-builder-manager-phases/v1\",\"phases\":[]}\n"));
  blocked(Buffer.from("# Requirements\n\ntext\n"), "manager-phase-roster");
});

test("roster entries cannot escape the exact approved package", () => {
  blocked(doc({ schemaVersion: "pa-builder-manager-phases/v1", phases: [phase("phase-one", { paths: ["src/other.ts"] })] }), "builder-phase-approved-scope");
  blocked(doc({ schemaVersion: "pa-builder-manager-phases/v1", phases: [phase("phase-one", { checks: ["unapproved"] })] }), "builder-phase-approved-scope");
  blocked(doc({ schemaVersion: "pa-builder-manager-phases/v1", phases: [phase("phase-one", { criteria: ["FR-99"] })] }), "builder-phase-approved-scope");
  blocked(doc({ schemaVersion: "pa-builder-manager-phases/v1", phases: [phase("phase-one", { command: "sh -c rm" })] }), "builder-phase-assignment");
  blocked(doc({ schemaVersion: "pa-builder-manager-phases/v2", phases: [phase()] }));
  blocked(doc({ schemaVersion: "pa-builder-manager-phases/v1", phases: [phase(), phase()] }));
  blocked(doc({ schemaVersion: "pa-builder-manager-phases/v1", phases: [] }));
  blocked(doc({ schemaVersion: "pa-builder-manager-phases/v1", phases: [phase("phase-one", { paths: ["../escape.ts"] })] }), "builder-phase-assignment");
  blocked(Buffer.from("```pa-builder-manager-phases\nnot-json\n```\n"));
  blocked(Buffer.from(`\`\`\`pa-builder-manager-phases\n${"x".repeat(65_537)}\n\`\`\`\n`));
});
