// PAP-406 V-9: approved-plan references and Manager working rules in a Builder primer.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NO_APPROVED_PLAN_SENTENCE, generatePrimer, renderBuilderSessionBlocks, type BuilderPrimerContext } from "../primer/index.js";
import type { RuntimeName } from "../types.js";
import { parseTeamYamlContent } from "../yaml-parser.js";

const RUNTIMES: readonly RuntimeName[] = ["pi", "claudecode"];
const PACKAGE = "/ai-usage/agent-teams/requirements/artifacts/PAP-406/r3/analysis-package.json";
const REPORT = "/ai-usage/agent-teams/requirements/artifacts/PAP-406/r3/report.html";
const OLD_REPORT = "/ai-usage/agent-teams/requirements/artifacts/PAP-406/r2/summary.htm";

const count = (text: string, part: string): number => text.split(part).length - 1;

test("no plan references: the block says so in exactly one fixed sentence", () => {
  assert.equal(NO_APPROVED_PLAN_SENTENCE, "No approved plan is attached to this ticket.");
  for (const runtime of RUNTIMES) {
    const block = renderBuilderSessionBlocks({ mode: "implement", ticket: "PAP-406", planReferences: [] }, runtime);
    const lines = block.split("\n");
    assert.equal(lines[0], "## Approved plan");
    assert.equal(lines[1], NO_APPROVED_PLAN_SENTENCE);
    assert.equal(count(block, NO_APPROVED_PLAN_SENTENCE), 1);
    assert.match(block, /Ask Sinh which plan to follow before changing repository files\./);
    assert.equal(lines.some(line => line.startsWith("- ")), false, "no reference list");
    assert.equal(count(block, "## "), 1, "implement has the approved-plan block only");
  }
});

test("plan references are listed by path with their kind and primary flag, never inlined", () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-builder-primer-"));
  try {
    const packagePath = join(dir, "analysis-package.json"), reportPath = join(dir, "report.html");
    writeFileSync(packagePath, JSON.stringify({ secretPlanBody: "PLAN-BODY-MUST-NOT-BE-INLINED" }));
    writeFileSync(reportPath, "<html><body>REPORT-BODY-MUST-NOT-BE-INLINED</body></html>");
    const context: BuilderPrimerContext = { mode: "implement", ticket: "PAP-406", planReferences: [
      { path: packagePath, type: "attachment", primary: true }, { path: reportPath, type: "report", primary: false },
      { path: PACKAGE, type: "attachment" }, { path: OLD_REPORT, type: "report" },
    ] };
    for (const runtime of RUNTIMES) {
      const block = renderBuilderSessionBlocks(context, runtime);
      const lines = block.split("\n");
      assert.equal(lines[0], "## Approved plan");
      assert.match(lines[1]!, /^These documents are attached to PAP-406\. Read them before you start\./);
      assert.deepEqual(lines.slice(2), [
        `- Analysis package (primary): ${packagePath}`, `- Report: ${reportPath}`, `- Analysis package: ${PACKAGE}`, `- Report: ${OLD_REPORT}`,
      ]);
      assert.doesNotMatch(block, /MUST-NOT-BE-INLINED|secretPlanBody|<html>/);
      assert.equal(block.includes(NO_APPROVED_PLAN_SENTENCE), false);
      assert.equal(block.includes("## Manager working rules"), false);
    }
    assert.match(renderBuilderSessionBlocks({ mode: "implement", planReferences: [{ path: REPORT }] }, "pi"), /attached to the ticket\./, "a missing ticket ID falls back to plain words");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("manager mode adds the working rules with the runtime's own operation names", () => {
  for (const planReferences of [[], [{ path: PACKAGE, primary: true }]]) {
    const pi = renderBuilderSessionBlocks({ mode: "manager", ticket: "PAP-406", planReferences }, "pi");
    const claude = renderBuilderSessionBlocks({ mode: "manager", ticket: "PAP-406", planReferences }, "claudecode");
    for (const block of [pi, claude]) {
      assert.ok(block.startsWith("## Approved plan\n"));
      assert.equal(count(block, "## Manager working rules"), 1);
      assert.ok(block.indexOf("## Approved plan") < block.indexOf("## Manager working rules"));
      assert.match(block, /\n\n## Manager working rules\n/);
      assert.match(block, /REPOSITORY_WRITE_GUARD/);
      assert.match(block, /It is a guardrail, not confinement/);
      assert.match(block, /Delegate by default/);
      assert.match(block, /prints one launch command and starts nothing/);
      assert.match(block, /`git status`, `git log` and `git diff` are always allowed/);
      assert.match(block, /files under this deployment's own directory/);
    }
    assert.match(pi, /the `pa_delegate` tool/);
    assert.match(pi, /the `pa_builder_writer` tool with action `claim`/);
    assert.match(pi, /`pa_builder_writer` with action `release`/);
    assert.doesNotMatch(pi, /cpa /);
    assert.match(claude, /`cpa delegate` in the shell/);
    assert.match(claude, /`cpa builder-writer claim` in the shell/);
    assert.match(claude, /`cpa builder-writer release`/);
    assert.doesNotMatch(claude, /pa_delegate|pa_builder_writer/);
  }
  assert.equal(renderBuilderSessionBlocks({ mode: "implement", ticket: "PAP-406", planReferences: [] }, "pi").includes("## Manager working rules"), false);
  assert.equal(renderBuilderSessionBlocks({ mode: "implement", ticket: "PAP-406", planReferences: [] }, "claudecode").includes("REPOSITORY_WRITE_GUARD"), false);
});

test("the generated primer places the Builder blocks between the objective and the runtime tools", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-builder-primer-"));
  try {
    mkdirSync(join(root, "skills"));
    const teamConfig = parseTeamYamlContent("name: builder\ndescription: Builder fixture team\nobjective: Build the ticket\nagents: []\ndeploy_modes:\n  - id: implement\n    label: Implement\n    mode_type: interactive\n  - id: manager\n    label: Manager\n    mode_type: interactive\n");
    for (const runtime of RUNTIMES) {
      const base = { runtime, teamConfig, skillsDir: join(root, "skills"), resolveFile: () => undefined, templateVars: { TICKET_ID: "PAP-406" },
        toolReference: { runtime, markdown: "Fixture tool reference." } };
      const plain = generatePrimer({ ...base, mode: "manager" });
      assert.equal(plain.includes("## Approved plan"), false);
      assert.equal(plain.includes("## Manager working rules"), false);
      assert.equal(plain.includes(NO_APPROVED_PLAN_SENTENCE), false);

      const manager = generatePrimer({ ...base, mode: "manager", builderSession: { mode: "manager", ticket: "PAP-406", planReferences: [{ path: PACKAGE, primary: true }] } });
      const order = ["## Objective", "## Approved plan", `- Analysis package (primary): ${PACKAGE}`, "## Manager working rules", "## Runtime Tools"].map(part => manager.indexOf(part));
      assert.ok(order.every(index => index >= 0), JSON.stringify(order));
      assert.deepEqual(order, [...order].sort((a, b) => a - b));
      assert.equal(count(manager, "## Approved plan"), 1);
      assert.ok(manager.includes(renderBuilderSessionBlocks({ mode: "manager", ticket: "PAP-406", planReferences: [{ path: PACKAGE, primary: true }] }, runtime)));

      const implement = generatePrimer({ ...base, mode: "implement", builderSession: { mode: "implement", ticket: "PAP-406", planReferences: [] } });
      assert.ok(implement.indexOf("## Objective") < implement.indexOf("## Approved plan"));
      assert.ok(implement.indexOf("## Approved plan") < implement.indexOf("## Runtime Tools"));
      assert.equal(count(implement, NO_APPROVED_PLAN_SENTENCE), 1);
      assert.equal(implement.includes("## Manager working rules"), false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
