import fs, { linkSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { captureTeamInstruction, TeamInstructionError } from "../teams/team-instruction.js";
import { buildSkillRegistryReport } from "../skills/index.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { getPlatformHomeDir } from "../paths.js";
import { getTeamModel, listAgentTeamWorkspaces, listTeamConfigs, loadTeamConfig, validateTeamSkillReferences } from "../teams/index.js";
import { parseTeamYamlContent } from "../yaml-parser.js";
import { directBuilderProfile } from "./builder-instruction-contract.js";
import { runScheduleCommand } from "../cli/commands/schedule.js";

const configRoot = process.env["PA_PHASE5_CONFIG_ROOT"];

function withConfigEnv(fn: (root: string, platform: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "pa-core-teams-config-"));
  const platform = join(root, "operator-config");
  const previous = {
    config: process.env["PA_PLATFORM_CONFIG"],
    home: process.env["PA_PLATFORM_HOME"],
    teams: process.env["PA_PLATFORM_TEAMS"],
    skills: process.env["PA_PLATFORM_SKILLS"],
  };

  try {
    const configDir = join(root, "config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.yaml"), `config_dir: ${platform}\n`);
    process.env["PA_PLATFORM_CONFIG"] = configDir;
    delete process.env["PA_PLATFORM_HOME"];
    delete process.env["PA_PLATFORM_TEAMS"];
    delete process.env["PA_PLATFORM_SKILLS"];
    fn(root, platform);
  } finally {
    restoreEnv("PA_PLATFORM_CONFIG", previous.config);
    restoreEnv("PA_PLATFORM_HOME", previous.home);
    restoreEnv("PA_PLATFORM_TEAMS", previous.teams);
    restoreEnv("PA_PLATFORM_SKILLS", previous.skills);
    rmSync(root, { recursive: true, force: true });
  }
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("teams module lists and loads team configs", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-teams-"));
  try {
    const teamsDir = join(root, "teams");
    mkdirSync(teamsDir, { recursive: true });
    writeFileSync(join(teamsDir, "builder.yaml"), [
      "name: builder",
      "description: Builder team",
      "model: sonnet",
      "objective: Build things",
      "agents:",
      "  - name: implementer",
      "    role: Writes code",
      "deploy_modes:",
      "  - id: default",
      "    label: Default",
      "  - id: hidden",
      "    label: Hidden",
      "    phone_visible: false",
    ].join("\n"));

    const configs = listTeamConfigs(teamsDir);
    assert.equal(configs.length, 1);
    assert.equal(configs[0]?.name, "builder");
    assert.equal(configs[0]?.deploy_modes.length, 1);
    assert.equal(loadTeamConfig("builder", teamsDir).agents[0]?.name, "implementer");
    assert.equal(getTeamModel("builder", teamsDir), "sonnet");
    assert.equal(getTeamModel("missing", teamsDir), "-");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("team discovery and validation use config_dir as the normal operator base", () => {
  withConfigEnv((_root, platform) => {
    const teamsDir = join(platform, "teams");
    mkdirSync(join(platform, "skills", "global", "pa-cli"), { recursive: true });
    mkdirSync(join(platform, "skills", "requirements"), { recursive: true });
    mkdirSync(join(platform, "teams", "builder", "modes"), { recursive: true });
    writeFileSync(join(platform, "skills", "global", "pa-cli", "SKILL.md"), "# pa-cli\n");
    writeFileSync(join(platform, "skills", "requirements", "review.md"), "# review\n");
    writeFileSync(join(platform, "teams", "builder", "modes", "implement.md"), "Implement\n");
    writeFileSync(join(teamsDir, "builder.yaml"), [
      "name: builder",
      "description: Builder team",
      "objective: Build things",
      "agents:",
      "  - name: implementer",
      "    role: Writes code",
      "    instruction: teams/builder/modes/implement.md",
      "deploy_modes:",
      "  - id: implement",
      "    label: Implement",
      "    objective: teams/builder/modes/implement.md",
      "    global_docs:",
      "      - skills/requirements/review.md",
      "    skills:",
      "      - name: pa-cli",
      "        inject-as: shared-skill",
    ].join("\n"));

    const configs = listTeamConfigs();
    assert.equal(configs.length, 1);
    assert.equal(configs[0]?.filePath, join(teamsDir, "builder.yaml"));
    assert.equal(loadTeamConfig("builder").agents[0]?.instruction, "teams/builder/modes/implement.md");
    assert.deepEqual(validateTeamSkillReferences(), []);
  });
});

test("validation reports objective, instruction, global doc, and shared skill paths", () => {
  withConfigEnv((_root, platform) => {
    const teamsDir = join(platform, "teams");
    mkdirSync(teamsDir, { recursive: true });
    writeFileSync(join(teamsDir, "builder.yaml"), [
      "name: builder",
      "description: Builder team",
      "objective: Build things",
      "agents:",
      "  - name: implementer",
      "    role: Writes code",
      "    instruction: teams/builder/missing-instruction.md",
      "deploy_modes:",
      "  - id: implement",
      "    label: Implement",
      "    objective: teams/builder/missing-objective.md",
      "    global_docs:",
      "      - skills/requirements/missing-review.md",
      "    skills:",
      "      - name: missing-shared-skill",
      "        inject-as: shared-skill",
    ].join("\n"));

    const missing = validateTeamSkillReferences();
    assert.deepEqual(missing.map((entry) => entry.kind).sort(), ["global_doc", "instruction", "objective", "shared_skill"]);
    assert.deepEqual(missing.map((entry) => entry.context).sort(), [
      "agent implementer instruction",
      "mode implement global_docs[0]",
      "mode implement objective",
      "mode implement shared skill missing-shared-skill",
    ]);
    assert.ok(missing.some((entry) => entry.resolvedPath === join(platform, "skills", "global", "missing-shared-skill", "SKILL.md")));
    assert.ok(missing.every((entry) => entry.teamConfigPath === join(teamsDir, "builder.yaml")));
  });
});

test("builder team config has no Anthropic deploy modes", (t) => {
  if (!configRoot || !existsSync(join(configRoot, "teams", "builder.yaml"))) return t.skip("external pa-platform-config fixture not available");
  const builder = parseTeamYamlContent(readFileSync(join(configRoot, "teams", "builder.yaml"), "utf-8"));
  const modeIds = builder.deploy_modes?.map((mode) => mode.id) ?? [];

  assert.ok(modeIds.length > 0);
  const executionMode = directBuilderProfile(configRoot) ? "orchestrator" : "implement";
  assert.equal(builder.default_mode, executionMode);
  assert.ok(
    ["ollama-cloud", "minimax", "openai", "deepseek", "opencode-go"].includes(
      builder.deploy_modes?.find((mode) => mode.id === executionMode)?.provider ?? "",
    ),
    `${executionMode} provider must be a supported provider`,
  );
  const implementModel = builder.deploy_modes?.find((mode) => mode.id === executionMode)?.model;
  if (implementModel !== undefined) {
    assert.ok(!/anthropic|claude/i.test(implementModel), `implement model must not be Anthropic/Claude (got ${implementModel})`);
  }
  assert.deepEqual(modeIds.filter((id) => id.includes("anthropic")), []);
  for (const removedMode of ["housekeeping-anthropic", "implement-anthropic", "worker-anthropic", "orchestrator-anthropic", "routine-anthropic"]) {
    assert.equal(modeIds.includes(removedMode), false);
  }
});

test("teams module lists agent team workspace folder counts", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-workspaces-"));
  try {
    const workspace = join(root, "agent-teams", "builder");
    mkdirSync(join(workspace, "inbox"), { recursive: true });
    mkdirSync(join(workspace, "ongoing"), { recursive: true });
    mkdirSync(join(workspace, "waiting-for-response"), { recursive: true });
    writeFileSync(join(workspace, "inbox", "a.md"), "a");
    writeFileSync(join(workspace, "waiting-for-response", "b.md"), "b");

    const workspaces = listAgentTeamWorkspaces(join(root, "agent-teams"));
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0]?.name, "builder");
    assert.equal(workspaces[0]?.inbox_count, 1);
    assert.equal(workspaces[0]?.waiting_for_response_count, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("validateTeamSkillReferences reports missing path with mode and agent context", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-team-skill-validation-"));
  try {
    const teamsDir = join(root, "teams");
    mkdirSync(teamsDir, { recursive: true });
    mkdirSync(join(root, "skills", "global", "pa-cli"), { recursive: true });
    writeFileSync(join(root, "skills", "global", "pa-cli", "SKILL.md"), "# pa-cli\n");
    writeFileSync(join(root, "skills", "existing-agent.md"), "# agent\n");

    writeFileSync(join(teamsDir, "builder.yaml"), [
      "name: builder",
      "description: Builder team",
      "objective: Build things",
      "agents:",
      "  - name: implementer",
      "    role: Writes code",
      "    instruction: skills/missing-agent-instruction.md",
      "    skill: skills/existing-agent.md",
      "deploy_modes:",
      "  - id: implement",
      "    label: Implement",
      "    objective: skills/missing-mode-objective.md",
      "    skills:",
      "      - name: pa-cli",
      "        inject-as: shared-skill",
    ].join("\n"));

    const missing = validateTeamSkillReferences(teamsDir, root, join(root, "skills", "global"));
    assert.equal(missing.length, 2);
    assert.deepEqual(missing.map((entry) => entry.reference).sort(), ["skills/missing-agent-instruction.md", "skills/missing-mode-objective.md"]);
    assert.deepEqual(missing.map((entry) => entry.context).sort(), ["agent implementer instruction", "mode implement objective"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("validateTeamSkillReferences resolves production-style paths and reports missing references", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-prod-skill-validation-"));
  const originalHome = process.env["PA_PLATFORM_HOME"];
  const originalTeams = process.env["PA_PLATFORM_TEAMS"];
  try {
    const teamsDir = join(root, "teams");
    mkdirSync(teamsDir, { recursive: true });
    mkdirSync(join(root, "skills", "global", "pa-cli"), { recursive: true });
    writeFileSync(join(root, "skills", "global", "pa-cli", "SKILL.md"), "# pa-cli\n");

    writeFileSync(join(teamsDir, "builder.yaml"), [
      "name: builder",
      "description: Builder team",
      "objective: skills/missing-team-objective.md",
      "agents:",
      "  - name: implementer",
      "    role: Writes code",
      "deploy_modes:",
      "  - id: implement",
      "    label: Implement",
      "    objective: skills/missing-mode-objective.md",
      "    skills:",
      "      - name: pa-cli",
      "        inject-as: shared-skill",
    ].join("\n"));

    process.env["PA_PLATFORM_HOME"] = root;
    process.env["PA_PLATFORM_TEAMS"] = teamsDir;

    const missing = validateTeamSkillReferences();
    assert.equal(missing.length, 2);
    assert.deepEqual(missing.map((entry) => entry.context).sort(), ["mode implement objective", "team objective"]);
    assert.deepEqual(missing.map((entry) => entry.resolvedPath).sort(), [
      resolve(root, "skills", "missing-mode-objective.md"),
      resolve(root, "skills", "missing-team-objective.md"),
    ]);
    assert.deepEqual(missing.map((entry) => entry.teamConfigPath), [join(teamsDir, "builder.yaml"), join(teamsDir, "builder.yaml")]);
  } finally {
    if (originalHome === undefined) delete process.env["PA_PLATFORM_HOME"];
    else process.env["PA_PLATFORM_HOME"] = originalHome;
    if (originalTeams === undefined) delete process.env["PA_PLATFORM_TEAMS"];
    else process.env["PA_PLATFORM_TEAMS"] = originalTeams;
    rmSync(root, { recursive: true, force: true });
  }
});

test("external operator managed team skill references resolve", (t) => {
  if (!configRoot || !existsSync(join(configRoot, "teams"))) return t.skip("external pa-platform-config fixture not available");
  const missing = validateTeamSkillReferences(join(configRoot, "teams"), configRoot, join(configRoot, "skills", "global"))
    .filter((reference) => !isAbsolute(reference.reference));
  assert.deepEqual(missing, []);
});

test("PAP-469 schedule distinguishes invalid team instructions from missing teams", t => {
  withConfigEnv((_, root) => {
    mkdirSync(join(root, "teams"), { recursive: true });
    writeFileSync(join(root, "teams/sample.yaml"), "name: sample\ninstruction: /PRIVATE-INPUT\nagents: []\n");
    // Even if validation regresses, a regular file cannot contain timer units.
    const prior = process.env.XDG_CONFIG_HOME;
    t.after(() => restoreEnv("XDG_CONFIG_HOME", prior));
    process.env.XDG_CONFIG_HOME = join(root, "teams/sample.yaml");
    const specs = ["sample", "sample:b"];
    for (const spec of specs) {
      for (const preview of [true, false]) {
        const errors: string[] = [];
        const args = preview ? [spec, "--dry-run"] : [spec];
        assert.equal(runScheduleCommand(args, { stdout: assert.fail, stderr: line => errors.push(line) }), 1);
        assert.equal(errors.length, 1);
        const message = errors[0]!;
        assert.match(message, preview ? /^Schedule preview failed\./ : /^Timer setup did not start\./);
        assert.match(message, /Source: Team sample, instruction/);
        assert.match(message, /Reason: .*relative Markdown path/);
        assert.match(message, preview ? /Resume Action: .*same schedule preview/ : /Resume Action: .*same timer setup.*again/);
        assert.doesNotMatch(message, /not found|PRIVATE-INPUT|validation/);
      }
    }
    const errors: string[] = [];
    assert.equal(runScheduleCommand(["absent", "--dry-run"], { stdout: assert.fail, stderr: line => errors.push(line) }), 1);
    assert.deepEqual(errors, ["Team not found: absent"]);
    writeFileSync(join(root, "teams/sample.yaml"), "name: sample\nobjective: Test\ninstruction: docs/team.md\nagents: []\n");
    for (const spec of specs) {
      const lines: string[] = [];
      assert.equal(runScheduleCommand([spec, "--dry-run"], { stdout: line => lines.push(line), stderr: assert.fail }), 0);
      assert.ok(lines[0]!.startsWith("Would schedule: pa-" + spec.replace(":", "-") + " "));
    }
  });
});

test("PAP-469 team instruction is independent of agent references", () => {
  withConfigEnv((_, root) => {
    mkdirSync(join(root, "teams"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "teams/sample.yaml"), "name: sample\ninstruction: docs/team.md\nagents: []\n");
    const missing = validateTeamSkillReferences();
    assert.deepEqual(missing.map(({ team, kind, reference }) => [team, kind, reference]), [["sample", "instruction", "docs/team.md"]]);
    writeFileSync(join(root, "docs/team.md"), "Team rules");
    assert.deepEqual(validateTeamSkillReferences(), []);
  });
});

test("PAP-469 only the winning filename or declared alias owns a field error", () => {
  withConfigEnv((_, root) => {
    const dir = join(root, "teams");
    mkdirSync(dir, { recursive: true });
    const write = (file: string, name: string, instruction: unknown) => writeFileSync(join(dir, file + ".yaml"),
      JSON.stringify({ name, instruction, deploy_modes: [{ id: "a", agents: [] }] }));
    write("alpha", "alpha", null);
    write("zeta", "sample", "docs/team.md");
    assert.equal(loadTeamConfig("sample").instruction, "docs/team.md");
    assert.deepEqual(loadTeamConfig("sample").deploy_modes![0]!.agents, []);
    assert.throws(() => loadTeamConfig("alpha"), TeamInstructionError);
    assert.throws(() => loadTeamConfig("unknown"), /Team not found/);
    write("beta", "sample", 9);
    assert.throws(() => loadTeamConfig("sample"), TeamInstructionError);
    write("sample", "sample", "docs/direct.md");
    assert.equal(loadTeamConfig("sample").instruction, "docs/direct.md");
    write("sample", "sample", " ");
    assert.throws(() => loadTeamConfig("sample"), TeamInstructionError);
    assert.deepEqual(validateTeamSkillReferences().map(row => row.teamConfigPath),
      ["alpha", "beta", "sample", "zeta"].map(name => join(dir, name + ".yaml")));
    assert.deepEqual(listTeamConfigs().map(row => row.name), ["sample"]);
    writeFileSync(join(dir, "alpha.yaml"), "name: alpha\ninstruction: null\ndeploy_modes:\n - id: a\n   skills: [{name: missing, inject-as: reference}]\n");
    assert.deepEqual(buildSkillRegistryReport().issues.map(issue => issue.skillName), ["missing"]);
  });
});

test("PAP-469 parser accepts omission only and rejects unsafe paths without echoing values", () => {
  assert.ok(!Object.hasOwn(parseTeamYamlContent("name: sample"), "instruction"));
  for (const instruction of [null, "", " ", 42, false, [], {}, "/outside.md", "docs/../outside.md", "docs/./team.md",
    "docs//team.md", "other/team.md", "docs/team.txt", "docs/.git/team.md", "docs/team.md\n"]) {
    assert.throws(() => parseTeamYamlContent(JSON.stringify({ name: "sample", instruction })),
      (e: unknown) => e instanceof TeamInstructionError && e.kind === "field" && !e.message.includes("outside"));
  }
});

test("PAP-469 bounded physical reads reject aliases before body access and reload after repair", () => {
  withConfigEnv((base, root) => {
    const team = parseTeamYamlContent("name: sample\ninstruction: docs/team.md");
    const file = join(root, "docs/team.md"), outside = join(base, "outside.md");
    const read = () => captureTeamInstruction(team)!;
    const rejects = (kind: string) => assert.throws(read, (e: unknown) => e instanceof TeamInstructionError && e.kind === kind);
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(outside, "Outside");
    const original = fs.readSync;
    let reads = 0, action = "";
    try {
      fs.readSync = ((...args: Parameters<typeof original>) => {
        if (action === "deny") throw Object.assign(new Error("private"), { code: "EACCES" });
        const count = original(...args);
        if (count) reads++;
        if (action === "replace") {
          action = "";
          renameSync(outside, file);
        }
        return count;
      }) as typeof original;
      syncBuiltinESMExports();
      rejects("missing");
      mkdirSync(file); rejects("unsafe"); rmSync(file, { recursive: true });
      writeFileSync(join(root, "inside.md"), "Inside");
      for (const target of [outside, join(root, "inside.md")]) {
        symlinkSync(target, file); rejects("unsafe"); unlinkSync(file);
        linkSync(target, file); rejects("unsafe"); unlinkSync(file);
      }
      const alias = join(base, "alias");
      symlinkSync(root, alias);
      writeFileSync(file, "Valid");
      process.env.PA_PLATFORM_HOME = alias;
      rejects("home");
      process.env.PA_PLATFORM_HOME = root;
      writeFileSync(file, "x".repeat(1_048_577)); rejects("size");
      assert.equal(reads, 0);
      writeFileSync(file, "x".repeat(1_048_576));
      const first = read();
      assert.equal(reads, 1);
      writeFileSync(file, "Repair");
      assert.equal(first.body.length, 1_048_576);
      assert.equal(read().body, "Repair");
      assert.equal(reads, 2);
      for (const empty of ["", " \t\n"]) { writeFileSync(file, empty); rejects("blank"); }
      writeFileSync(file, Buffer.from([255])); rejects("encoding");
      writeFileSync(file, "Stable");
      action = "deny"; rejects("read");
      action = "replace"; rejects("read");
      assert.equal(read().body, "Outside");
    } finally { fs.readSync = original; syncBuiltinESMExports(); }
  });
});
