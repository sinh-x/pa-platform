import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { runTrackedPi } from "../../../pi-pa/src/run.js";
import { runTrackedClaude } from "../../../claudecode-pa/src/run.js";
import { builderFixture, clearPaEnvironment } from "./builder-session-fixture.js";

clearPaEnvironment();
const fixture = (name: string) => readFileSync(new URL(`./fixtures/pap-466/p5/${name}.json`, import.meta.url), "utf8");
const team = fixture("reviewer");
const bodies: Record<string, string> = JSON.parse(fixture("reviewer-bodies"));
const runs = { pi: runTrackedPi, claudecode: runTrackedClaude };
const ticket = "PAP-466";
const objective = "Review local fixture only.";

// This oracle checks the actual saved preview, not a direct composer render
// or the later paired/installed verification manifest. These fixtures use no
// nested headings, so every outer level-two heading is significant.
function verify(primer: string, host: keyof typeof runs, mode: "analysis" | "development") {
  const cli = host === "pi" ? "ppa" : "cpa";
  assert.ok(primer.startsWith(`# PA Deployment Primer\nRuntime: ${host}\nTeam: reviewer\nMode: ${mode}\n> **Ticket:** ${ticket}\n## Additional Instructions\n`), "exact launcher header");
  const headings = [...primer.matchAll(/^## (.+)$/gm)];
  assert.deepEqual(headings.map(row => row[1]), ["Additional Instructions", "Administrative Artifact Routing", "Objective", "Runtime Tools", "Recording this session", "Active Bulletins", "Team", "Agents", "Available Procedures", "Project Agent Guides", "Deployment Instructions", "Skills", "Launch facts"], "outer framing and order");
  function block(title: string) {
    const index = headings.findIndex(row => row[1] === title);
    const row = headings[index]!;
    return primer.slice(row.index! + row[0].length, headings[index + 1]?.index).trim();
  }
  assert.ok(block("Additional Instructions").split("\n").includes(objective), "original objective in launcher framing");
  assert.equal(block("Objective"), bodies[`${mode}-objective`], "configured mode objective");
  assert.equal(block("Team"), "Local reviewer team for inert layout checks.", "team block");
  assert.equal(block("Agents"), mode === "analysis" ? "### Agent: analyst-checker\nRole: Check analysis fixture only." : "### Agent: development-checker\nRole: Check development fixture only.", "explicit reviewer role");
  assert.equal(block("Project Agent Guides"), `${bodies.reader!.replace("<runtime-adapter>", cli)}\n${bodies[mode]}`, "mandatory guide bodies in order");
}

for (const host of ["pi", "claudecode"] as const) for (const mode of ["analysis", "development"] as const) {
  test(`P5 reviewer ${host}/${mode}: real tracked preview and two independent failing controls`, async t => {
    const f = builderFixture();
    try {
      const home = join(f.dir, "home");
      mkdirSync(join(home, "docs"));
      writeFileSync(join(home, "teams/reviewer.yaml"), team);
      for (const [name, body] of Object.entries(bodies)) writeFileSync(join(home, `docs/${name}.md`), body);
      const stdout: string[] = [], stderr: string[] = [];
      const noDispatch = () => assert.fail("reviewer preview attempted dispatch");
      const code = await runs[host](["--team", "reviewer", "--mode", mode, "--ticket", ticket, "--headless", "--objective", objective, "--dry-run"], {
        cwd: f.repo, binary: join(f.dir, "no-native-binary"), env: { ...process.env, NO_COLOR: "1" },
        io: { stdout: text => stdout.push(text), stderr: text => stderr.push(text) },
        run: noDispatch, detach: noDispatch,
      });
      assert.equal(code, 0, stderr.join("\n"));
      assert.match(stdout.join("\n"), /^Dry run: nothing was started or recorded\./m);
      const paths = [...stdout.join("\n").matchAll(/^Primer: (.+)$/gm)];
      assert.equal(paths.length, 1);
      const path = realpathSync(paths[0]![1]!);
      const rel = relative(realpathSync(join(f.dir, "ai-usage")), path);
      assert.ok(rel && !isAbsolute(rel) && rel.split(sep)[0] !== "..");
      assert.equal(existsSync(process.env.PA_REGISTRY_DB!), false, "no preview registration");
      const primer = readFileSync(path, "utf8");
      verify(primer, host, mode);
      assert.throws(() => verify(primer.replace("## Objective\n", "## Changed outer framing\n\n## Objective\n"), host, mode), /outer framing and order/);
      assert.throws(() => verify(primer.replace(bodies[mode]!, "Changed required block."), host, mode), /mandatory guide bodies in order/);
      t.diagnostic(`PAP-466 metric reviewer-${host}-${mode} ${Buffer.byteLength(primer)} bytes`);
    } finally { f.cleanup(); }
  });
}
