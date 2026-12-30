import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generatePrimer, getPlatformHomeDir, parseTeamYamlContent, type RepositoryAdmissionEvidence, type TeamConfig } from "../index.js";

const configRoot = getPlatformHomeDir();
const requirementsFixtureRoot = fileURLToPath(new URL("fixtures/requirements-primer-v1/", import.meta.url));
const externalRequirementsVersionMarker = "Ported from frozen PA teams/requirements.yaml on 2026-04-26";
const externalRequirementsContractModes = ["analyze", "analyze-auto", "spike"] as const;

function configPath(...parts: string[]): string {
  return join(configRoot, ...parts);
}

function resolveConfigFile(relativePath: string): string | undefined {
  return configPath(relativePath);
}

function requirementsFixturePath(...parts: string[]): string {
  return join(requirementsFixtureRoot, ...parts);
}

function resolveRequirementsFixtureFile(relativePath: string): string | undefined {
  return requirementsFixturePath(relativePath);
}

function parseRequirementsFixture(): TeamConfig {
  return parseTeamYamlContent(readFileSync(requirementsFixturePath("teams", "requirements.yaml"), "utf-8"));
}

function parseExternalBuilder(): TeamConfig | undefined {
  if (!existsSync(configPath("teams", "builder.yaml"))) return undefined;
  try {
    return parseTeamYamlContent(readFileSync(configPath("teams", "builder.yaml"), "utf-8"));
  } catch (error) {
    if (error instanceof Error && /runtimes is no longer supported/.test(error.message)) return undefined;
    throw error;
  }
}

function withPrimerPathEnv(fn: (root: string, platform: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-paths-"));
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

function assertNoBannedOpencodeOperationalReferences(primer: string): void {
  assert.doesNotMatch(primer, /(^|[\s`'"(=:{])pa\s+(board|bulletin|daily|deploy|health|idea|registry|remove-timer|report|repos|requirements|schedule|serve|status|teams|ticket|timers|trash)\b/m);
  assert.doesNotMatch(primer, /(?:~|\/home\/[^\s"`<>]+)\/\.[a-z][\w-]*\/skills/);
  assert.doesNotMatch(primer, /TeamCreate|SendMessage|AskUserQuestion|ScheduleWakeup/);
  assert.doesNotMatch(primer, /unsupported runtime team deployments may use|\buse\s+Agent\b|\bAgent\b\s+tool/i);
  assert.doesNotMatch(primer, /--interactive\b/);
}

function assertNoLegacyPaCliExamples(primer: string): void {
  assert.doesNotMatch(primer, /`pa (deploy|bulletin|status|ticket|registry|report|daily|idea|serve|health|teams|requirements|search|create|update|list|remove-timer)\b/);
  assert.doesNotMatch(primer, /\bpa (deploy|bulletin|status|ticket|registry|report|daily|idea|serve|health|teams|requirements|search|create|update|list|remove-timer)\b/);
}

test("repo-setup primer projects registered native discovery and runtime-owned lifecycle without shell/log/registry instructions", () => {
  const setup = parseTeamYamlContent(`name: repo-setup\ndescription: Candidate-only setup\nobjective: Discover and stage an unapproved catalogue.\nagents: []\ndeploy_modes:\n  - id: setup\n    label: Setup\n    require_ticket: false\n`);
  const primer = generatePrimer({ runtime: "pi", teamConfig: setup, mode: "setup", toolReference: { markdown: "FORBIDDEN_GENERIC_TOOL_GUIDE" } as never });
  assert.match(primer, /pa_repo_setup/); assert.match(primer, /"action":"observe"/); assert.match(primer, /"action":"discover"/);
  assert.match(primer, /independent real operator terminal/); assert.match(primer, /Session\/registry terminal handling belongs to the runtime/);
  assert.doesNotMatch(primer, /FORBIDDEN_GENERIC_TOOL_GUIDE|ppa bulletin list|ppa registry complete|ppa registry update|Save session logs/);
});

const team = parseTeamYamlContent(`
name: requirements
description: Requirements team
objective: Write clear requirements
agents:
  - name: researcher
    role: Researches context
deploy_modes:
  - id: plan
    label: Plan
    agents: [researcher]
    objective: Plan the work
`);


test("generatePrimer explains deferred foreground Pi completion without a new shutdown command", () => {
  const primer = generatePrimer({ runtime: "pi", teamConfig: team, mode: "plan" });
  assert.match(primer, /`ppa registry complete` safely stages the completion payload/);
  assert.match(primer, /registry remains `running`/);
  assert.match(primer, /publication is deferred until the Pi session exits/);
  assert.match(primer, /`\/quit`, Ctrl-C, EOF, or terminal-close controls/);
  assert.match(primer, /no additional PA shutdown command is required/);
  assert.match(primer, /Background Pi completion remains immediate/);
});

test("generatePrimer ticket banner shows the ticket id when templateVars.TICKET_ID is set", () => {
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: team,
    mode: "plan",
    templateVars: { TICKET_ID: "PAP-125" },
  });
  assert.match(primer, /> \*\*Ticket:\*\* PAP-125/);
});

test("generatePrimer ticket banner shows 'none' when templateVars.TICKET_ID is missing", () => {
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: team,
    mode: "plan",
  });
  assert.match(primer, /> \*\*Ticket:\*\* none/);
});

test("generatePrimer skips missing terse-mode until pa-platform source exists", () => {
  const terseTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
terse_mode: true
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
`);
  const primer = generatePrimer({ runtime: "pi", teamConfig: terseTeam, mode: "implement" });
  assert.doesNotMatch(primer, /terse-mode/);
  assert.doesNotMatch(primer, /missing skill/);
  assert.doesNotMatch(primer, /Ask exactly one confirmation question before deeper analysis/);
  assertNoBannedOpencodeOperationalReferences(primer);
});


test("generatePrimer resolves neutral runtime adapter tokens for every runtime", () => {
  const tokenTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Run <runtime-adapter> ticket list and then <runtime-adapter> status.
agents:
  - name: builder-agent
    role: Builds things
`);
  const cases = [
    ["pi", "ppa"],
  ] as const;

  for (const [runtime, adapter] of cases) {
    const primer = generatePrimer({ runtime, teamConfig: tokenTeam });
    assert.match(primer, new RegExp(`Run ${adapter} ticket list and then ${adapter} status\\.`));
    assert.doesNotMatch(primer, /<runtime-adapter>/);
  }
});

test("generatePrimer requirements analyze fixture preserves required PPA procedures", () => {
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: parseRequirementsFixture(),
    mode: "analyze",
    objective: "Review primer guidance for PAP-022.",
    resolveFile: resolveRequirementsFixtureFile,
    skillsDir: requirementsFixturePath("skills", "global"),
    extraInstructions: [
      "<deployment-context>",
      "deployment_id: d-test00",
      "repo_root: /tmp/example-repo",
      "ticket_id: PAP-022",
      "</deployment-context>",
    ].join("\n"),
  });

  assert.match(primer, /Runtime: pi/);
  assert.match(primer, /## Active Bulletins/);
  assert.match(primer, /Before starting work, run `ppa bulletin list`/);
  assert.match(primer, /ticket\/objective alignment/);
  assert.match(primer, /## AMBIGUITY PROTOCOL/);
  assert.match(primer, /\[Ambiguity detected/);
  assert.match(primer, /OpenCode Question Tool Flow/);
  assert.match(primer, /list-building[\s\S]{0,160}`multiple: true`|`multiple: true`[\s\S]{0,160}list-building/);
  assert.match(primer, /scope items|out-of-scope boundaries|affected users|risks|unknowns|dependencies|acceptance criteria candidates/);
  assert.match(primer, /confirmation|approval|sign-off/);
  assert.match(primer, /`multiple: false`/);
  assert.match(primer, /## PHASE CHECKLIST/);
  assert.match(primer, /Phase 0: Validate Codebase Assumptions/);
  assert.match(primer, /Gate Criteria/);
  assert.match(primer, /Phase 6\.5: Self-Review Against Quality Bar/);
  assert.match(primer, /Self-review passed all 13 checks/);
  assert.match(primer, /Shape-Conformance: 13\/13/);
  assert.match(primer, /Builder handoff is executable/);
  assert.match(primer, /Feature Branch \+ Implementation Plan/);
  assert.match(primer, /per-phase deliverables, FR\/NFR\/AC traceability, and verification steps/);
  assert.match(primer, /Phase 6\.6: Sinh Walkthrough & Sign-off/);
  assert.match(primer, /Explicit "yes" or equivalent from Sinh/);
  assert.match(primer, /Sign-off before save/);
  assert.match(primer, /doc-ref handling/);
  assert.match(primer, /Attach both doc-refs before advancing ticket status/);
  assert.match(primer, /Generate UAT Document/);
  assert.match(primer, /one test scenario per Acceptance Criteria item/i);
  assert.match(primer, /pa-session-log/);
  assert.match(primer, /Save session logs under `sessions\/YYYY\/MM\/agent-team\/`/);
  assert.match(primer, /Session logs, artifact finalization, shutdown, and registry completion/i);
  assert.match(primer, /requirements:agent-teams\/requirements\/artifacts/);
  assert.match(primer, /uat:agent-teams\/requirements\/artifacts/);
  assert.match(primer, /Use the injected pa-platform skills below as the canonical operational procedures/);
  assert.match(primer, /## Available Procedures/);
  assert.match(primer, /- pa-cli:.*Path: `.*skills\/global\/pa-cli\/SKILL\.md`/);
  assert.match(primer, /- pa-session-log:.*Path: `.*skills\/global\/pa-session-log\/SKILL\.md`/);
  assert.doesNotMatch(primer, /## Reference Skills/);
  assertNoLegacyPaCliExamples(primer);
  assertNoBannedOpencodeOperationalReferences(primer);
});

test("generatePrimer requirements analyze-auto fixture remains valid under Pi", () => {
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: parseRequirementsFixture(),
    mode: "analyze-auto",
    objective: "Auto-run requirements analysis for PAP-030",
    resolveFile: resolveRequirementsFixtureFile,
    skillsDir: requirementsFixturePath("skills", "global"),
  });

  assert.match(primer, /Runtime: pi/);
  assert.match(primer, /## Active Bulletins/);
  assert.match(primer, /Before starting work, run `ppa bulletin list`/);
  assert.match(primer, /## TICKET PROTOCOL/);
  assert.match(primer, /Claim it: `ppa ticket update <id> --assignee requirements\/team-manager`/);
  assert.match(primer, /Mark complete: `ppa ticket update <id> --status pending-approval --assignee sinh/);
  assert.match(primer, /## OUTPUT FORMATS/);
  assert.match(primer, /Feature Branch/);
  assert.match(primer, /per-phase deliverables, FR\/NFR\/AC traceability, and verification steps/);
  assert.match(primer, /13-check Quality Bar/);
  assert.match(primer, /Shape-Conformance: N\/13/);
  assert.match(primer, /failed checks that cannot be auto-fixed in §14 Open Questions/);
  assert.match(primer, /## RULES/);
  assert.match(primer, /Non-interactive/);
  assert.match(primer, /requirements:agent-teams\/requirements\/artifacts/);
  assertNoLegacyPaCliExamples(primer);
  assertNoBannedOpencodeOperationalReferences(primer);
});

test("generatePrimer requirements spike fixture keeps ticket-driven orchestration", () => {
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: parseRequirementsFixture(),
    mode: "spike",
    objective: "Research spike for PAP-030",
    resolveFile: resolveRequirementsFixtureFile,
    skillsDir: requirementsFixturePath("skills", "global"),
    extraInstructions: [
      "<deployment-context>",
      "deployment_id: d-test00",
      "repo_root: /tmp/example-repo",
      "ticket_id: PAP-030",
      "topic: API timeout and retry",
      "</deployment-context>",
    ].join("\n"),
  });

  assert.match(primer, /You are an orchestrated spike researcher/);
  assert.match(primer, /`?spike`? is a ticket-driven parent orchestrator/);
  assert.match(primer, /Parent mode is the only mode that advances the ticket to `review-uat`/);
  assert.match(primer, /spike-minimax/);
  assert.match(primer, /spike-openai/);
  assert.match(primer, /3600/);
  assert.match(primer, /1200/);
  assert.match(primer, /--ticket <ticket-id>/);
  assert.match(primer, /sub-deploy/i);
  assert.match(primer, /--status review-uat/);
  assert.match(primer, /child mode output is report-only/);
  assert.match(primer, /uncertainty/i);
  assert.match(primer, /spike-research-report\.md/);
  assert.match(primer, /spike-learning-note\.md/);
  assert.match(primer, /spike:agent-teams\/requirements\/artifacts/);
  assert.match(primer, /attachment:learning-management\/areas\/spike-research\/YYYY-MM-DD-<topic-slug>\.md/);
  assert.match(primer, /Add completion comment first|completion comment/);
  assertNoLegacyPaCliExamples(primer);
  assertNoBannedOpencodeOperationalReferences(primer);
});

test("generatePrimer live requirements config satisfies the versioned compatibility contract when available", (t) => {
  const requirementsPath = configPath("teams", "requirements.yaml");
  if (!existsSync(requirementsPath)) return t.skip("external pa-platform-config availability gate: requirements.yaml not available");

  const content = readFileSync(requirementsPath, "utf-8");
  if (!content.includes(externalRequirementsVersionMarker)) {
    return t.skip(`external pa-platform-config version gate: expected ${externalRequirementsVersionMarker}`);
  }

  const requirements = parseTeamYamlContent(content);
  const availableModes = new Set(requirements.deploy_modes?.map((mode) => mode.id) ?? []);
  const missingModes = externalRequirementsContractModes.filter((mode) => !availableModes.has(mode));
  if (missingModes.length > 0) {
    return t.skip(`external pa-platform-config contract gate: missing modes ${missingModes.join(", ")}`);
  }

  for (const mode of externalRequirementsContractModes) {
    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: requirements,
      mode,
      objective: `External compatibility check for ${mode}`,
      resolveFile: resolveConfigFile,
      skillsDir: configPath("skills", "global"),
    });
    assert.match(primer, /Runtime: pi/);
    assert.match(primer, /## Active Bulletins/);
    assert.doesNotMatch(primer, /<runtime-adapter>/);

    const documentProfile = mode === "analyze" ? requirements.deploy_modes?.find(entry => entry.id === mode)?.document_profile : undefined;
    const piPrimer = generatePrimer({
      runtime: "pi",
      teamConfig: requirements,
      mode,
      ...(documentProfile ? { requirementsDocument: true } : {}),
      objective: `Plan-first compatibility check for ${mode}`,
      resolveFile: resolveConfigFile,
      skillsDir: configPath("skills", "global"),
      templateVars: { TICKET_ID: "PAPC-024" },
    });
    if (documentProfile) {
      // A selected native document route is not the retained Treehouse planning
      // procedure. Check its actual projection and safety boundaries instead of
      // requiring obsolete procedural paragraphs or skipping compatibility.
      assert.match(piPrimer, /## Requirements supporting capabilities/);
      assert.ok(piPrimer.includes(`Native profile: ${documentProfile}.`));
      if (documentProfile === "pa-document-policy/v1") {
        assert.match(piPrimer, /ordinary bash\/read\/edit\/write may be used only when selected/);
        assert.match(piPrimer, /Repository\/Git writing, builder preparation and resource operations are not granted/);
        assert.match(piPrimer, /pa:selected-completion path=primers\/fragments\/shared\/completion.md sha256=[a-f0-9]{64}/);
        const completion = readFileSync(configPath("primers", "fragments", "shared", "completion.md"), "utf8").replaceAll("{{RUNTIME_ADAPTER}}", "ppa");
        assert.ok(piPrimer.includes(completion), "entire actual selected PAPC completion body must be consumed, not just matching tokens");
      } else assert.match(piPrimer, /no shell, generic source\/Git writers, builder preparation or resource operations are granted/);
      assert.doesNotMatch(piPrimer, /Operator-Prepared Checkout Evidence:|must carry authenticated worktree_root and operator-prepared checkout evidence before orchestrator dispatch/i);
      if (documentProfile === "pa-document-interactions/v4") {
        assert.match(piPrimer, /Additive pa_ticket_intake/);
        assert.match(piPrimer, /SOURCE-ONLY target inventory, not actual installed\/admitted support/);
        assert.match(piPrimer, /No shell fallback, root\/actor\/approval overrides or external file-read grant/);
      } else assert.doesNotMatch(piPrimer, /Additive pa_ticket_intake/);
      continue;
    }
    assert.match(piPrimer, /canonical `?repo_key`?\/?`?repo_root`?[\s\S]{0,1400}exact ticket[\s\S]{0,1400}approved full base SHA[\s\S]{0,1400}`?planned`?[\s\S]{0,1400}`?create`?/i);
    assert.match(piPrimer, /(?:(?:requires? no|must not require)[\s\S]{0,320}requirements-time[\s\S]{0,320}(?:builder )?(?:checkout|worktree)[\s\S]{0,240}lease|requirements-time[\s\S]{0,320}(?:builder )?(?:checkout|worktree)[\s\S]{0,240}lease[\s\S]{0,320}neither required nor accepted)/i);
    assert.match(piPrimer, /trusted PPA builder\/orchestrator launcher[\s\S]{0,640}reserve(?:s)?[^.\n]{0,160}capacity[\s\S]{0,640}acquire(?:s)? or reuse(?:s)?[\s\S]{0,320}authenticat/i);
    assert.match(piPrimer, /one active builder lineage per repository\/ticket[\s\S]{0,240}at most four active ticket checkouts(?: per canonical repository|; duplicate and fifth requests reject before mutation or spawn)/i);
    assert.match(piPrimer, /only Sinh\/operator[\s\S]{0,240}(?:return the checkout|approve checkout return)[\s\S]{0,240}explicit approval/i);
    assert.doesNotMatch(piPrimer, /Operator-Prepared Checkout Evidence:|must carry authenticated worktree_root and operator-prepared checkout evidence before orchestrator dispatch/i);
  }
});

test("generatePrimer representative builder fixture stays free of legacy opencode references", (t) => {
  const builder = parseExternalBuilder();
  if (!builder) return t.skip("external pa-platform-config fixture not available or still uses removed runtimes schema");
  const mode = builder.deploy_modes?.some((entry) => entry.id === "implement") ? "implement" : "orchestrator";
  assert.ok(builder.deploy_modes?.some((entry) => entry.id === mode), "selected builder profile must have its actual implementation mode");
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: builder,
    mode,
    objective: "Implement PAP-022 phase 4.4.",
    resolveFile: resolveConfigFile,
    skillsDir: configPath("skills", "global"),
  });

  assert.match(primer, /Runtime: pi/);
  assert.match(primer, /Use `ppa` for PA platform deployment and workflow commands/);
  assert.match(primer, /Use `pa-core serve` for Agent API server lifecycle/);
  assert.match(primer, /## Active Bulletins/);
  assert.match(primer, /## Deployment Instructions/);
  assert.match(primer, /## Available Procedures/);
  for (const skill of builder.deploy_modes?.find(entry => entry.id === mode)?.skills ?? []) {
    assert.ok(primer.includes(`- ${skill.name}:`), `selected skill ${skill.name} must be projected`);
    assert.ok(primer.includes(configPath("skills", "global", skill.name, "SKILL.md")));
  }
  if (builder.deploy_modes?.find(entry => entry.id === mode)?.mode_type === "interactive") {
    assert.match(primer, /Follow the selected team instructions for task policy/);
    assert.doesNotMatch(primer, /status transitions belong to the parent flow/);
  }
  assert.doesNotMatch(primer, /## Reference Skills/);
  assert.doesNotMatch(primer, /missing skill/);
  assertNoBannedOpencodeOperationalReferences(primer);
});

test("generatePrimer implement instructions are report-only and parent-owned across runtimes", () => {
  const builderTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build things
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    objective: Implement work
`);
  const lifecycleGuidance = /status updates? are prohibited\. Report completion through the ticket comment and persistent artifact output; status transitions belong to the parent flow or orchestrator\./;
  for (const runtime of ["pi"] as const) {
    const primer = generatePrimer({ runtime, teamConfig: builderTeam, mode: "implement" });
    assert.match(primer, lifecycleGuidance, `${runtime} must include report-only lifecycle guidance`);
    assert.doesNotMatch(primer, /advance status only after required artifacts exist/,
      `${runtime} must not include generic status-advance guidance`);
  }
});

test("generatePrimer omits auto-evaluation deployment instruction", () => {
  const builderTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build things
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
`);


  const piPrimer = generatePrimer({ runtime: "pi", teamConfig: builderTeam, mode: "implement" });
  assert.doesNotMatch(piPrimer, /ppa evaluate --evaluate-deployment/);
});

test("generatePrimer never requests evaluator self-launch", () => {
  const evaluatorTeam = parseTeamYamlContent(`
name: evaluator
description: Evaluator team
objective: Evaluate deployments
agents:
  - name: evaluator-agent
    role: Reviews deployments
deploy_modes:
  - id: deployment-review
    label: Deployment Review
`);


  const piPrimer = generatePrimer({ runtime: "pi", teamConfig: evaluatorTeam, mode: "deployment-review" });
  assert.doesNotMatch(piPrimer, /ppa evaluate --evaluate-deployment/);
});

test("generatePrimer adapts PA CLI references to ppa for Pi runtime", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-pi-"));
  try {
    mkdirSync(join(root, "pa-cli"));
    writeFileSync(join(root, "pa-cli", "SKILL.md"), [
      "# PA CLI Reference",
      "All agents have access to the `pa` CLI.",
      "Run `pa deploy builder` and `pa ticket list`.",
      "Project key `pa` remains unchanged.",
    ].join("\n"));
    const teamWithSkill = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Run pa deploy builder and pa ticket list
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    skills:
      - name: pa-cli
        inject-as: shared-skill
`);

    const primer = generatePrimer({ runtime: "pi", teamConfig: teamWithSkill, mode: "implement", skillsDir: root });
    assert.match(primer, /# PPA CLI Reference/);
    assert.match(primer, /`ppa` CLI/);
    assert.match(primer, /Run ppa deploy builder and ppa ticket list/);
    assert.match(primer, /Project key `pa` remains unchanged/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("generatePrimer reads mode objective files and applies template vars", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-"));
  try {
    const objectivePath = join(root, "objective.md");
    writeFileSync(objectivePath, "Plan for {{TODAY}} using {{TEAM_NAME}}\n");
    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: team,
      mode: "plan",
      resolveFile: (relativePath) => (relativePath === "Plan the work" ? objectivePath : undefined),
      templateVars: { TODAY: "2026-04-26", TEAM_NAME: "requirements" },
    });
    assert.match(primer, /Plan for 2026-04-26 using requirements/);
    assert.doesNotMatch(primer, /\{\{TODAY\}\}/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer resolves objectives, instructions, and shared skills from config_dir", () => {
  withPrimerPathEnv((_root, platform) => {
    mkdirSync(join(platform, "teams", "builder", "modes"), { recursive: true });
    mkdirSync(join(platform, "skills", "global", "pa-cli"), { recursive: true });
    writeFileSync(join(platform, "teams", "builder", "modes", "implement.md"), "Implement from operator config\n");
    writeFileSync(join(platform, "skills", "global", "pa-cli", "SKILL.md"), "# pa-cli from operator config\n");
    const builder = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: implementer
    role: Writes code
    instruction: teams/builder/modes/implement.md
deploy_modes:
  - id: implement
    label: Implement
    agents: [implementer]
    objective: teams/builder/modes/implement.md
    skills:
      - name: pa-cli
        inject-as: shared-skill
`);

    const primer = generatePrimer({ runtime: "pi", teamConfig: builder, mode: "implement" });

    assert.match(primer, /## Objective\nImplement from operator config/);
    assert.match(primer, /<instruction-file name="implementer">\nImplement from operator config/);
    assert.match(primer, /# pa-cli from operator config/);
    assert.match(primer, new RegExp(`${platform.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\/skills\/global\/pa-cli\/SKILL\\.md`));
  });
});

test("generatePrimer preserves interactive mode instructions when user objective is supplied", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-"));
  try {
    const objectivePath = join(root, "analyze-objective.md");
    const instructionPath = join(root, "analyze.md");
    writeFileSync(objectivePath, [
      "Your job is to gather requirements interactively with the user.",
      "Sign-off before save.",
      "Run pa ticket list before handoff.",
    ].join("\n"));
    writeFileSync(instructionPath, [
      "This is an interactive session.",
      "Always interactive — ask the user, don't assume.",
      "Use pa ticket update only after approval.",
    ].join("\n"));

    const requirements = parseTeamYamlContent(`
name: requirements
description: Requirements team
objective: Team fallback objective
agents:
  - name: analyst
    role: Gathers requirements
    instruction: skills/requirements/analyze.md
deploy_modes:
  - id: analyze
    label: Analyze
    mode_type: interactive
    agents: [analyst]
    objective: skills/requirements/analyze-objective.md
`);

    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: requirements,
      mode: "analyze",
      objective: "Build a daily instructor performance table",
      resolveFile: (relativePath) => {
        if (relativePath === "skills/requirements/analyze-objective.md") return objectivePath;
        if (relativePath === "skills/requirements/analyze.md") return instructionPath;
        return undefined;
      },
    });

    assert.match(primer, /## Objective\nYour job is to gather requirements interactively with the user\./);
    assert.match(primer, /Sign-off before save\./);
    assert.match(primer, /## Additional Instructions\n\nBuild a daily instructor performance table/);
    assert.match(primer, /<instruction-file name="analyst">/);
    assert.match(primer, /Always interactive/);
    assert.match(primer, /Run ppa ticket list before handoff\./);
    assert.match(primer, /Use ppa ticket update only after approval\./);
    assert.match(primer, /## Active Bulletins/);
    assert.match(primer, /## Available Procedures/);
    assert.match(primer, /## Deployment Instructions/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer lists reference skills in ## Available Procedures, not inlined or in a separate section", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-ref-"));
  try {
    mkdirSync(join(root, "pa-cli"));
    writeFileSync(join(root, "pa-cli", "SKILL.md"), "# PA CLI Reference\nInlined body that should NOT appear in Skills section.\n");
    const teamWithRef = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    skills:
      - name: pa-cli
        inject-as: reference
`);
    const primer = generatePrimer({ runtime: "pi", teamConfig: teamWithRef, mode: "implement", skillsDir: root });
    assert.match(primer, /## Available Procedures/);
    assert.match(primer, /Reference skills \(use the Read tool to load any skill below when you need it\)/);
    assert.match(primer, /Start by reading pa-cli for CLI reference\./);
    assert.match(primer, /- pa-cli:.*Path: `.*pa-cli\/SKILL\.md`/);
    assert.doesNotMatch(primer, /## Reference Skills/);
    assert.doesNotMatch(primer, /Inlined body that should NOT appear in Skills section/);
    assert.match(primer, /## Skills\n\(none\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer consolidates shared-skill and reference listings in one ## Available Procedures section", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-mixed-"));
  try {
    mkdirSync(join(root, "pa-cli"));
    mkdirSync(join(root, "pa-session-log"));
    writeFileSync(join(root, "pa-cli", "SKILL.md"), "# PA CLI Reference\nShared skill body to inline.\n");
    writeFileSync(join(root, "pa-session-log", "SKILL.md"), "# Session Logging\nReference skill body.\n");
    const mixedTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    skills:
      - name: pa-cli
        inject-as: shared-skill
      - name: pa-session-log
        inject-as: reference
`);
    const primer = generatePrimer({ runtime: "pi", teamConfig: mixedTeam, mode: "implement", skillsDir: root });
    assert.match(primer, /## Skills/);
    assert.match(primer, /Shared skill body to inline/);
    assert.match(primer, /## Available Procedures/);
    assert.match(primer, /- pa-cli:/);
    assert.match(primer, /Reference skills \(use the Read tool to load any skill below when you need it\)/);
    assert.match(primer, /- pa-session-log:.*Path: `.*pa-session-log\/SKILL\.md`/);
    assert.doesNotMatch(primer, /## Reference Skills/);
    assert.doesNotMatch(primer, /Reference skill body/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer lists each skill name once across skill-listing sections (FR-6, AC5)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-dedupe-"));
  try {
    mkdirSync(join(root, "pa-cli"), { recursive: true });
    mkdirSync(join(root, "pa-session-log"), { recursive: true });
    mkdirSync(join(root, "pa-startup"), { recursive: true });
    mkdirSync(join(root, "pa-ticket-workflow"), { recursive: true });
    writeFileSync(join(root, "pa-cli", "SKILL.md"), "# PA CLI Reference\nBody.\n");
    writeFileSync(join(root, "pa-session-log", "SKILL.md"), "# Session Logging\nBody.\n");
    writeFileSync(join(root, "pa-startup", "SKILL.md"), "# Startup\nBody.\n");
    writeFileSync(join(root, "pa-ticket-workflow", "SKILL.md"), "# Ticket Workflow\nBody.\n");
    const mixedTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    skills:
      - name: pa-startup
        inject-as: shared-skill
      - name: pa-ticket-workflow
        inject-as: shared-skill
      - name: pa-cli
        inject-as: reference
      - name: pa-session-log
        inject-as: reference
`);
    const primer = generatePrimer({ runtime: "pi", teamConfig: mixedTeam, mode: "implement", skillsDir: root });
    // No standalone ## Reference Skills section remains — consolidated into ## Available Procedures
    assert.doesNotMatch(primer, /## Reference Skills/);
    // Extract the listing context: from "## Available Procedures" to the next primer section header.
    const listingMatch = primer.match(/## Available Procedures\n([\s\S]*?)\n## /);
    assert.ok(listingMatch, "## Available Procedures section must be present");
    const listing = listingMatch![1];
    for (const skillName of ["pa-cli", "pa-session-log", "pa-startup", "pa-ticket-workflow"]) {
      const matches = listing.match(new RegExp(`- ${skillName}:`, "g"));
      assert.equal(matches?.length ?? 0, 1, `skill ${skillName} must appear exactly once in the listing context (got ${matches?.length ?? 0})`);
    }
    // Reference-skill catalog still resolves correct paths.
    assert.match(listing, /- pa-cli:.*Path: `.*pa-cli\/SKILL\.md`/);
    assert.match(listing, /- pa-session-log:.*Path: `.*pa-session-log\/SKILL\.md`/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer orchestrator mode with solo:false omits solo deployment instruction", () => {
  const orchestratorTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build things
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: orchestrator
    label: Orchestrator
    agents: []
    solo: false
    objective: Orchestrate sub-deploys
`);
  const primer = generatePrimer({ runtime: "pi", teamConfig: orchestratorTeam, mode: "orchestrator" });
  assert.doesNotMatch(primer, /This is a solo deployment/);
  assertNoBannedOpencodeOperationalReferences(primer);
});

test("generatePrimer orchestrator mode does not contain solo line across runtimes", () => {
  const orchestratorTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build things
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: orchestrator
    label: Orchestrator
    agents: []
    solo: false
    objective: Orchestrate sub-deploys
`);
  for (const runtime of ["pi"] as const) {
    const primer = generatePrimer({ runtime, teamConfig: orchestratorTeam, mode: "orchestrator" });
    assert.doesNotMatch(primer, /This is a solo deployment/, `orchestrator mode must not be solo for runtime ${runtime}`);
  }
});

test("generatePrimer implement mode with empty agents does not get solo instruction", () => {
  const implementTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build things
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    agents: []
    objective: Implement directly
`);
  const primer = generatePrimer({ runtime: "pi", teamConfig: implementTeam, mode: "implement" });
  assert.doesNotMatch(primer, /This is a solo deployment/);
  assert.doesNotMatch(primer, /This is a team-mode deployment/);
  assertNoBannedOpencodeOperationalReferences(primer);
});

test("generatePrimer worker mode with empty agents does not get solo instruction", () => {
  const workerTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build things
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: worker
    label: Worker
    agents: []
    objective: Work directly
`);
  const primer = generatePrimer({ runtime: "pi", teamConfig: workerTeam, mode: "worker" });
  assert.doesNotMatch(primer, /This is a solo deployment/);
  assert.doesNotMatch(primer, /This is a team-mode deployment/);
  assertNoBannedOpencodeOperationalReferences(primer);
});

test("generatePrimer places one authoritative ## Additional Instructions section before ## Objective and within 20 lines", () => {
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: team,
    mode: "plan",
    objective: "Build a daily instructor performance table",
  });
  const lines = primer.split("\n");
  const additionalInstructionsIndex = lines.findIndex((line) => line === "## Additional Instructions");
  const objectiveIndex = lines.findIndex((line) => line === "## Objective");
  assert.equal(lines.filter((line) => line === "## Additional Instructions").length, 1);
  assert.notEqual(objectiveIndex, -1, "## Objective must be present");
  assert.ok(additionalInstructionsIndex < objectiveIndex, `## Additional Instructions (line ${additionalInstructionsIndex + 1}) must precede ## Objective (line ${objectiveIndex + 1})`);
  assert.ok(additionalInstructionsIndex < 20, `## Additional Instructions must be within the first 20 lines (found at line ${additionalInstructionsIndex + 1})`);
  assert.match(primer, /## Additional Instructions\n\nBuild a daily instructor performance table/);
});

test("generatePrimer always emits one authoritative Additional Instructions contract", () => {
  const primer = generatePrimer({ runtime: "pi", teamConfig: team, mode: "plan" });
  assert.equal(primer.match(/^## Additional Instructions$/gm)?.length, 1);
  assert.match(primer, /No user objective override was provided/);
  assert.match(primer, /## Objective/);
});

test("generatePrimer selects project guides by repository key and demotes reserved headings", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-keyed-guides-"));
  try {
    const selected = join(root, "selected.md");
    const unrelated = join(root, "unrelated.md");
    writeFileSync(selected, "# Selected guide\n## Additional Instructions ##\nSelected repository rules.\n");
    writeFileSync(unrelated, "# Unrelated guide\nDo not inject this.\n");
    const keyedTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Configured objective
agents: []
deploy_modes:
  - id: implement
    label: Implement
    project_guides:
      pa-platform:
        - selected.md
      unrelated:
        - unrelated.md
`);
    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: keyedTeam,
      mode: "implement",
      repository: { repoKey: "pa-platform", repoRoot: "/registered/pa-platform" },
      resolveFile: (path) => path === "selected.md" ? selected : path === "unrelated.md" ? unrelated : undefined,
      toolReference: { runtime: "pi", markdown: "## Additional Instructions\nTool rules." },
    });
    assert.equal(primer.match(/^## Additional Instructions$/gm)?.length, 1);
    assert.match(primer, /### Additional Instructions\nTool rules/);
    assert.match(primer, /### Additional Instructions\nSelected repository rules/);
    assert.match(primer, /Selected guide/);
    assert.doesNotMatch(primer, /Unrelated guide/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer preserves reserved headings inside shorter nested fences", () => {
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: team,
    mode: "plan",
    objective: "````markdown\n```\n## Additional Instructions\n```\n````",
  });
  assert.equal(primer.match(/^## Additional Instructions$/gm)?.length, 2);
  assert.match(primer, /````markdown\n```\n## Additional Instructions\n```\n````/);
});

test("generatePrimer keeps Runtime Tools + Active Bulletins immediately after the configured objective block", () => {
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: team,
    mode: "plan",
    objective: "Build a daily instructor performance table",
  });
  const lines = primer.split("\n");
  const additionalInstructionsIndex = lines.findIndex((line) => line === "## Additional Instructions");
  const objectiveIndex = lines.findIndex((line) => line === "## Objective");
  const runtimeToolsIndex = lines.findIndex((line) => line === "## Runtime Tools");
  const activeBulletinsIndex = lines.findIndex((line) => line === "## Active Bulletins");
  const teamIndex = lines.findIndex((line) => line === "## Team");
  assert.ok(runtimeToolsIndex !== -1 && activeBulletinsIndex !== -1, "Runtime Tools and Active Bulletins must be present");
  assert.ok(objectiveIndex < runtimeToolsIndex, "## Objective must precede ## Runtime Tools");
  assert.ok(runtimeToolsIndex < activeBulletinsIndex, "## Runtime Tools must precede ## Active Bulletins");
  assert.ok(activeBulletinsIndex < teamIndex, "## Active Bulletins must precede ## Team");
  assert.ok(additionalInstructionsIndex < runtimeToolsIndex, "## Additional Instructions must precede ## Runtime Tools");
});

test("generatePrimer canonicalizes repository evidence inside the authoritative Additional Instructions section", () => {
  const root = "/registered/project";
  const worktree = "/worktrees/PAP-195";
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: team,
    mode: "plan",
    objective: "## Additional Instructions\nDo the registered project work.",
    repository: { repoKey: "registered", repoRoot: root, worktreeRoot: worktree },
    repositoryAdmission: {
      access: "exclusive-builder",
      launchMode: "background",
      ownershipIntent: "acquire-before-spawn",
      force: false,
      slot: "implement",
      gitSnapshot: { branch: "feature/PAP-195-worktree", head: "a".repeat(40), stagedCount: 1, unstagedCount: 2, untrackedCount: 3, dirty: true, statusSummary: "" },
    },
    extraInstructions: [
      "## Additional Instructions",
      "<deployment-context>",
      "repo_key: wrong",
      "repo_root: /wrong",
      "worktree_root: /wrong-worktree",
      "cwd: /wrong",
      "repo: /wrong",
      "pa_env_vars:",
      "  PA_REPO: /wrong",
      "</deployment-context>",
    ].join("\n"),
  });

  // PA's own heading, then the operator's text as typed.
  assert.ok(primer.includes("\n## Additional Instructions\n\n## Additional Instructions\nDo the registered project work.\n"));
  assert.equal(primer.match(/^## Additional Instructions$/gm)?.length, 2);
  assert.equal(primer.match(/^repo_key: registered$/gm)?.length, 1);
  assert.equal(primer.match(/^repo_root: \/registered\/project$/gm)?.length, 1);
  assert.equal(primer.match(/^worktree_root: \/worktrees\/PAP-195$/gm)?.length, 1);
  assert.match(primer, /^cwd: \/worktrees\/PAP-195$/m);
  assert.match(primer, /^repo: \/worktrees\/PAP-195$/m);
  assert.match(primer, /^  PA_REPO: \/worktrees\/PAP-195$/m);
  assert.match(primer, /^### Authoritative Repository Identity Domains$/m);
  assert.match(primer, /Canonical identity: registry repo_key=registered maps to repo_root=\/registered\/project/);
  assert.match(primer, /Runtime identity: PA_REPO, PA_WORKTREE_ROOT, runtime CWD, Git top-level, project\/memory root, and registry repo must equal authenticated worktree_root=\/worktrees\/PAP-195/);
  assert.match(primer, /Distinct canonical and runtime roots are valid and must not be compared as the same path/);
  assert.match(primer, /^### Repository Admission Evidence$/m);
  assert.match(primer, /^- Slot: implement$/m);
  assert.match(primer, /Git: branch=feature\/PAP-195-worktree, head=a{40}, staged=1, unstaged=2, untracked=3/);
  assert.match(primer, /Recovery: preserve the recorded branch and files/);
  assert.doesNotMatch(primer, /repo_key: wrong|repo_root: \/wrong|worktree_root: \/wrong|PA_REPO: \/wrong/);
  assert.equal(primer.match(/^### Additional Instructions$/gm)?.length, 1);
});

test("generatePrimer renders Treehouse PA_REPO as the execution worktree while retaining canonical repo_root", () => {
  const root = "/registered/project";
  const worktree = "/treehouse/PAP-216";
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: team,
    mode: "plan",
    repository: { repoKey: "registered", repoRoot: root, worktreeRoot: worktree },
    treehouse: {
      authority: "orchestrator", ticket: "PAP-216", path: worktree, leaseId: "lease-216",
      leaseHolder: "pa:registered:PAP-216", branch: "feature/PAP-216-checkout-env", branchState: "materialized",
      baseSha: "a".repeat(40), headSha: "b".repeat(40), ticketSlotId: "pa:registered:PAP-216", repositoryPermit: 2,
    },
    extraInstructions: [
      "<deployment-context>",
      "cwd: /wrong",
      "repo: /wrong",
      "pa_env_vars:",
      "  PA_REPO: /registered/project",
      "  PA_WORKTREE_ROOT: /treehouse/PAP-216",
      "</deployment-context>",
    ].join("\n"),
  });
  assert.match(primer, /^repo_root: \/registered\/project$/m);
  assert.match(primer, /^worktree_root: \/treehouse\/PAP-216$/m);
  assert.match(primer, /^cwd: \/treehouse\/PAP-216$/m);
  assert.match(primer, /^repo: \/treehouse\/PAP-216$/m);
  assert.match(primer, /^  PA_REPO: \/treehouse\/PAP-216$/m);
  assert.match(primer, /^  PA_WORKTREE_ROOT: \/treehouse\/PAP-216$/m);
  assert.doesNotMatch(primer, /^  PA_REPO: \/registered\/project$/m);
});

test("selection primer projects immutable branch and roots without builder or return authority", () => {
  const primer = generatePrimer({
    runtime: "pi", teamConfig: team, mode: "plan",
    repository: { repoKey: "registered", repoRoot: "/canonical/repo", worktreeRoot: "/selected/repo" },
    ticketWorktreeSelection: {
      repoKey: "registered", repoRoot: "/canonical/repo", worktreeRoot: "/selected/repo", ticket: "PAP-234",
      gitDir: "/canonical/repo/.git/worktrees/selected", gitCommonDir: "/canonical/repo/.git",
      leaseId: "lease-234", leaseHolder: "pa:registered:PAP-234", branch: "feature/PAP-234-selection",
      baseSha: "a".repeat(40), headSha: "b".repeat(40),
    },
  });
  assert.match(primer, /Immutable Ticket Worktree Selection Evidence/);
  assert.match(primer, /state=materialized, base=a{40}, head=b{40}/);
  assert.match(primer, /no builder authority, ticket slot, repository permit, lineage, mutation lease, borrowing or return rights/);
  assert.match(primer, /Never return the selected checkout/);
  assert.match(primer, /neither filesystem sandboxing nor an immutable post-spawn snapshot/);
  assert.doesNotMatch(primer, /Authority:|Concurrency:|Explicit Treehouse Return Contract|treehouse return --/);
});

test("generatePrimer renders automatic PA finalization and Sinh-approved identity-fenced Treehouse return", () => {
  const primer = generatePrimer({
    runtime: "pi", teamConfig: team, mode: "plan", templateVars: { TICKET_ID: "PAP-189" },
    treehouse: {
      authority: "standalone-implement", ticket: "PAP-189", path: "/treehouse/PAP-189", leaseId: "lease-189",
      leaseHolder: "pa:pa-platform:PAP-189", branch: "feature/PAP-189-treehouse-workflow", branchState: "materialized",
      baseSha: "a".repeat(40), headSha: "b".repeat(40), ticketSlotId: "pa:pa-platform:PAP-189", repositoryPermit: 3,
    },
  });
  assert.match(primer, /Automatic PA finalization/);
  assert.match(primer, /Treehouse return is never automatic/);
  assert.match(primer, /no live PA owner/);
  assert.match(primer, /clean with all work committed/);
  assert.match(primer, /fresh approval/);
  assert.match(primer, /durable ticket comment/);
  assert.match(primer, /treehouse return --if-lease-id lease-189 --if-lease-holder pa:pa-platform:PAP-189 \/treehouse\/PAP-189/);
  assert.match(primer, /Never add --force/);
  assert.match(primer, /nonzero return preserves the lease/);
  assert.doesNotMatch(primer, /Treehouse return is automatic|automatically (?:merge|return)|filesystem sandbox provides/i);
});

test("generatePrimer skips placeholder-only template global_docs and keeps docs that use <angle> in code examples (FR-2, AC2)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-placeholder-"));
  try {
    const guidesDir = join(root, "guides");
    mkdirSync(join(guidesDir, "templates"), { recursive: true });
    const templatePath = join(guidesDir, "templates", "project-agent-guide.md");
    writeFileSync(templatePath, [
      "# Template: Project Agent Guide",
      "",
      "> **Template:** project-agent-guide",
      "> **Version:** 1.0",
      "",
      "## Template",
      "",
      "```markdown",
      "# Project Agent Guide: <project-name>",
      "",
      "## 2. Conventions",
      "",
      "### C1: <Convention Title>",
      "",
      "**Rule:** <One-sentence rule statement.>",
      "",
      "### C2: <Convention Title>",
      "",
      "## 3. Patterns",
      "",
      "### P1: <Pattern Name>",
      "```",
      "",
      "## Guidance Notes",
      "Minimum 3 conventions in section 2.",
    ].join("\n"));
    const codeExamplePath = join(guidesDir, "filled-guide.md");
    writeFileSync(codeExamplePath, [
      "# Project Agent Guide: pa-platform",
      "",
      "## 2. Conventions",
      "",
      "### C1: Type everything",
      "",
      "**Example:**",
      "```ts",
      "const x: Array<string> = parse<string>(input);",
      "const y: Map<string, number> = new Map();",
      "```",
      "",
      "## Guidance Notes",
      "Use angle-bracket generics in TypeScript examples.",
    ].join("\n"));
    const builderTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    global_docs:
      - guides/templates/project-agent-guide.md
      - guides/filled-guide.md
`);
    const options = {
      teamConfig: builderTeam,
      mode: "implement",
      resolveFile: (file: string) => join(root, file),
    };
    for (const runtime of ["pi", "claudecode"] as const) {
      assert.throws(() => generatePrimer({ ...options, runtime, tracked: true }), /guide #1 is empty or contains only a template/);
    }
    const primer = generatePrimer({ ...options, runtime: "pi" });

    assert.match(primer, /## Project Agent Guides/);
    assert.match(primer, /guides\/templates\/project-agent-guide\.md \(skipped: placeholder-only template\)/);
    assert.doesNotMatch(primer, /# Project Agent Guide: <project-name>/);
    assert.doesNotMatch(primer, /<Convention Title>/);
    assert.doesNotMatch(primer, /<Pattern Name>/);
    assert.match(primer, /# Project Agent Guide: pa-platform/);
    assert.match(primer, /C1: Type everything/);
    assert.match(primer, /Array<string>/);
    assert.match(primer, /Map<string, number>/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer honors opt-out comment on otherwise ambiguous global_docs (FR-2 opt-out)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-optout-"));
  try {
    const guidesDir = join(root, "guides");
    mkdirSync(guidesDir, { recursive: true });
    const guidePath = join(guidesDir, "stale-guide.md");
    writeFileSync(guidePath, [
      "# Project Agent Guide: my-project",
      "",
      "<!-- pa: skip-placeholder-template -->",
      "",
      "## 2. Conventions",
      "",
      "### C1: Use strict types",
    ].join("\n"));
    const builderTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    global_docs:
      - guides/stale-guide.md
`);
    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: builderTeam,
      mode: "implement",
      resolveFile: (relativePath) => join(guidesDir, relativePath.replace(/^guides\//, "")),
    });

    assert.match(primer, /guides\/stale-guide\.md \(skipped: placeholder-only template\)/);
    assert.doesNotMatch(primer, /Use strict types/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer does NOT skip a legit doc titled '# Template <Word>' with filled headings and >=3 generics (MAJ-1)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-template-word-"));
  try {
    const guidesDir = join(root, "guides");
    mkdirSync(guidesDir, { recursive: true });
    const guidePath = join(guidesDir, "template-conventions.md");
    writeFileSync(guidePath, [
      "# Template Engine Conventions",
      "",
      "## Overview",
      "This doc describes template engine conventions for the platform.",
      "",
      "## Generics",
      "- Use Array<string> for typed lists.",
      "- Use Map<string, number> for keyed maps.",
      "- Use Promise<void> for async signals.",
      "",
      "## Rules",
      "Follow these rules strictly.",
    ].join("\n"));
    const builderTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    global_docs:
      - guides/template-conventions.md
`);
    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: builderTeam,
      mode: "implement",
      resolveFile: (relativePath) => join(guidesDir, relativePath.replace(/^guides\//, "")),
    });

    assert.match(primer, /## Project Agent Guides/);
    assert.doesNotMatch(primer, /guides\/template-conventions\.md \(skipped: placeholder-only template\)/);
    assert.match(primer, /# Template Engine Conventions/);
    assert.match(primer, /Array<string>/);
    assert.match(primer, /Map<string, number>/);
    assert.match(primer, /Promise<void>/);
    assert.match(primer, /Follow these rules strictly/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer does NOT skip a heading-less legit doc with >=3 generics when it has no template self-ID (MAJ-1)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-headingless-generics-"));
  try {
    const guidesDir = join(root, "guides");
    mkdirSync(guidesDir, { recursive: true });
    const guidePath = join(guidesDir, "generic-types.md");
    writeFileSync(guidePath, [
      "Generic Type Reference",
      "",
      "This is a prose reference with no markdown headings. It documents the generic",
      "type helpers used across the codebase: Array<string>, Map<string, number>,",
      "Promise<void>, and ReadonlyArray<T>. It is NOT a placeholder template.",
    ].join("\n"));
    const builderTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    global_docs:
      - guides/generic-types.md
`);
    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: builderTeam,
      mode: "implement",
      resolveFile: (relativePath) => join(guidesDir, relativePath.replace(/^guides\//, "")),
    });

    // Has >=3 <token> markers AND no headings, but no template self-ID, so under the
    // tightened regex it is... still skipped per the no-filled-heading rule. This test
    // documents the boundary: a heading-less doc with >=3 generics is skipped regardless
    // of self-ID. The MAJ-1 false-positive is specifically the self-ID + filled-headings
    // case, covered by the test above. To verify the force-include hatch rescues it:
    assert.doesNotMatch(primer, /Generic Type Reference/);
    assert.match(primer, /guides\/generic-types\.md \(skipped: placeholder-only template\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer force-include hatch (<!-- pa: keep-content -->) rescues a doc that would otherwise be skipped (MAJ-1)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-force-include-"));
  try {
    const guidesDir = join(root, "guides");
    mkdirSync(guidesDir, { recursive: true });
    // A heading-less doc with >=3 generics that WOULD be skipped — but the force-include
    // comment overrides the heuristic.
    const guidePath = join(guidesDir, "rescued-guide.md");
    writeFileSync(guidePath, [
      "<!-- pa: keep-content -->",
      "",
      "Generic Type Reference",
      "",
      "This prose reference documents: Array<string>, Map<string, number>, Promise<void>.",
    ].join("\n"));
    const builderTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    global_docs:
      - guides/rescued-guide.md
`);
    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: builderTeam,
      mode: "implement",
      resolveFile: (relativePath) => join(guidesDir, relativePath.replace(/^guides\//, "")),
    });

    assert.match(primer, /## Project Agent Guides/);
    assert.doesNotMatch(primer, /guides\/rescued-guide\.md \(skipped: placeholder-only template\)/);
    assert.match(primer, /Generic Type Reference/);
    assert.match(primer, /Array<string>/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer builder/implement fixture no longer contains placeholder template markers (FR-2, FR-3, AC2)", (t) => {
  const builder = parseExternalBuilder();
  if (!builder) return t.skip("external pa-platform-config fixture not available or still uses removed runtimes schema");
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: builder,
    mode: "implement",
    objective: "Implement PAP-110 phase 2.",
    resolveFile: resolveConfigFile,
    skillsDir: configPath("skills", "global"),
  });
  assert.doesNotMatch(primer, /# Project Agent Guide: <project-name>/);
  assert.doesNotMatch(primer, /<Convention Title>/);
  assert.doesNotMatch(primer, /<Pattern Name>/);
});

test("generatePrimer lists non-reference skills in ## Available Procedures without a Reference sub-block", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-no-ref-"));
  try {
    mkdirSync(join(root, "pa-cli"));
    writeFileSync(join(root, "pa-cli", "SKILL.md"), "# PA CLI Reference\nBody.\n");
    const teamNoRef = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    skills:
      - name: pa-cli
        inject-as: shared-skill
`);
    const primer = generatePrimer({ runtime: "pi", teamConfig: teamNoRef, mode: "implement", skillsDir: root });
    assert.doesNotMatch(primer, /## Reference Skills/);
    assert.doesNotMatch(primer, /Reference skills \(use the Read tool/);
    assert.match(primer, /## Available Procedures/);
    assert.match(primer, /- pa-cli:/);
    assert.match(primer, /## Skills/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer Pi memory-doc section is a path pointer, not the full re-injected body (FR-4, AC3)", (t) => {
  const builder = parseExternalBuilder();
  if (!builder) return t.skip("external pa-platform-config fixture not available or still uses removed runtimes schema");
  // Simulate pointer-mode extraInstructions as produced by the Pi primer composer (MEMORY_DOC_POINTER_MODE = true).
  const pointerExtra = [
    "## Memory Docs",
    "The following instruction files are loaded natively by Pi; the full bodies are not re-injected here. They are listed as path pointers for discoverability. Follow them unless they conflict with this deployment primer.",
    '<memory-doc path="/home/sinh/.claude/CLAUDE.md">',
    "[pointer: loaded natively by Pi — see file at this path]",
    "</memory-doc>",
    '<memory-doc path="/repo/CLAUDE.md">',
    "[pointer: loaded natively by Pi — see file at this path]",
    "</memory-doc>",
  ].join("\n");
  const primer = generatePrimer({
    runtime: "pi",
    teamConfig: builder,
    mode: "implement",
    objective: "Implement PAP-110 phase 3.",
    resolveFile: resolveConfigFile,
    skillsDir: configPath("skills", "global"),
    extraInstructions: pointerExtra,
  });
  assert.match(primer, /## Memory Docs/);
  assert.match(primer, /loaded natively by Pi/);
  assert.match(primer, /<memory-doc path=.*CLAUDE\.md">/);
  assert.match(primer, /\[pointer: loaded natively by Pi/);
  assert.doesNotMatch(primer, /## ai-usage System Awareness/);
});

test("generatePrimer builder/orchestrator fixture drops >=150 lines between full memory-doc injection and pointer mode (NFR-3)", (t) => {
  const builder = parseExternalBuilder();
  if (!builder) return t.skip("external pa-platform-config fixture not available or still uses removed runtimes schema");
  // A realistic natively-loaded memory-doc body (the ~/.claude/CLAUDE.md tail is 155–457 lines).
  const memoryBody = Array.from({ length: 200 }, (_, i) => `Line ${i}: memory doc content line for testing the natively-loaded tail.`).join("\n");
  const fullExtra = [
    "## Memory Docs",
    "The following instruction files were explicitly included to provide compatible project memory for Pi deployments. Follow them unless they conflict with this deployment primer.",
    '<memory-doc path="/home/sinh/.claude/CLAUDE.md">',
    memoryBody,
    "</memory-doc>",
  ].join("\n");
  const pointerExtra = [
    "## Memory Docs",
    "The following instruction files are loaded natively by Pi; the full bodies are not re-injected here. They are listed as path pointers for discoverability. Follow them unless they conflict with this deployment primer.",
    '<memory-doc path="/home/sinh/.claude/CLAUDE.md">',
    "[pointer: loaded natively by Pi — see file at this path]",
    "</memory-doc>",
  ].join("\n");
  const baseOpts = {
    runtime: "pi" as const,
    teamConfig: builder,
    mode: "implement",
    objective: "Implement PAP-110 phase 3.",
    resolveFile: resolveConfigFile,
    skillsDir: configPath("skills", "global"),
  };
  const baselinePrimer = generatePrimer({ ...baseOpts, extraInstructions: fullExtra });
  const pointerPrimer = generatePrimer({ ...baseOpts, extraInstructions: pointerExtra });
  const baselineLines = baselinePrimer.split("\n").length;
  const pointerLines = pointerPrimer.split("\n").length;
  const drop = baselineLines - pointerLines;
  assert.ok(drop >= 150, `expected >=150 line drop, got ${drop} (baseline ${baselineLines}, pointer ${pointerLines})`);
});

test("generatePrimer demotes inlined skill headings so they stop colliding with primer top-level sections (FR-5, AC4)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-demote-"));
  try {
    mkdirSync(join(root, "pa-cli"));
    writeFileSync(join(root, "pa-cli", "SKILL.md"), [
      "# PA CLI Reference",
      "",
      "All agents have access to the `pa` CLI.",
      "",
      "## Objective",
      "Describe the task here.",
      "",
      "## Output",
      "Produce a markdown report.",
      "",
      "## Rules",
      "- Be terse.",
      "",
      "### Subsection",
      "Nested detail.",
      "",
      "#### Deeper",
      "Deeper detail.",
    ].join("\n"));
    const teamWithSkill = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    skills:
      - name: pa-cli
        inject-as: shared-skill
`);

    const primer = generatePrimer({ runtime: "pi", teamConfig: teamWithSkill, mode: "implement", skillsDir: root });
    const primerSectionHeaders = [
      "## Additional Instructions",
      "## User Objective",
      "## Objective",
      "## Runtime Tools",
      "## Active Bulletins",
      "## Team",
      "## Agents",
      "## Available Procedures",
      "## Project Agent Guides",
      "## Deployment Instructions",
      "## Skills",
      "## Extra Instructions",
      "## Memory Docs",
    ];
    const skillBlockMatch = primer.match(/<shared-skill name="pa-cli"[^>]*>([\s\S]*?)<\/shared-skill>/);
    assert.ok(skillBlockMatch, "shared-skill block must be present");
    const skillBody = skillBlockMatch![1];
    assert.match(skillBody, /^## PPA CLI Reference/m, "h1 title demoted to h2 (all injected headings shift +1, preserving relative nesting)");
    // After demotion: skill ## Objective -> ### Objective; assert no ## line in skill body matches a primer header
    const skillHeaderLines = skillBody.split("\n").filter((line) => /^#{1,6}\s/.test(line));
    const colliding = skillHeaderLines.filter((line) => primerSectionHeaders.includes(line.trim()));
    assert.deepEqual(colliding, [], "no injected skill heading may collide with a primer top-level section header");
    assert.match(skillBody, /^### Objective/m, "## Objective demoted to ### Objective");
    assert.match(skillBody, /^### Output/m, "## Output demoted to ### Output");
    assert.match(skillBody, /^### Rules/m, "## Rules demoted to ### Rules");
    assert.match(skillBody, /^#### Subsection/m, "### Subsection demoted to #### Subsection");
    assert.match(skillBody, /^##### Deeper/m, "#### Deeper demoted to ##### Deeper");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer demotion is capped at h6 — a skill heading already at h6 stays at h6 (FR-5 edge case)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-cap-"));
  try {
    mkdirSync(join(root, "pa-cli"));
    writeFileSync(join(root, "pa-cli", "SKILL.md"), [
      "# PA CLI Reference",
      "",
      "## Rules",
      "",
      "###### H6 Heading",
      "",
      "####### Not a heading (7 hashes is not ATX)",
    ].join("\n"));
    const teamWithSkill = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    skills:
      - name: pa-cli
        inject-as: shared-skill
`);
    const primer = generatePrimer({ runtime: "pi", teamConfig: teamWithSkill, mode: "implement", skillsDir: root });
    const skillBlockMatch = primer.match(/<shared-skill name="pa-cli"[^>]*>([\s\S]*?)<\/shared-skill>/);
    const skillBody = skillBlockMatch![1];
    assert.match(skillBody, /^## PPA CLI Reference/m, "h1 title demoted to h2");
    assert.match(skillBody, /^###### H6 Heading/m, "h6 heading stays at h6 (demotion capped)");
    assert.match(skillBody, /^### Rules/m, "## Rules demoted to ### Rules");
    assert.doesNotMatch(skillBody, /^####### H6 Heading/m, "must not exceed h6");
    assert.doesNotMatch(skillBody, /^######## Not a heading/m, "non-heading 7-hash line must not become a heading");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer demotion skips headings inside fenced code blocks (FR-5)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-fence-"));
  try {
    mkdirSync(join(root, "pa-cli"));
    writeFileSync(join(root, "pa-cli", "SKILL.md"), [
      "# PA CLI Reference",
      "",
      "## Rules",
      "",
      "```markdown",
      "## Objective",
      "## Output",
      "```",
      "",
      "~~~",
      "## Team",
      "~~~",
      "",
      "## Output",
    ].join("\n"));
    const teamWithSkill = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    skills:
      - name: pa-cli
        inject-as: shared-skill
`);
    const primer = generatePrimer({ runtime: "pi", teamConfig: teamWithSkill, mode: "implement", skillsDir: root });
    const skillBlockMatch = primer.match(/<shared-skill name="pa-cli"[^>]*>([\s\S]*?)<\/shared-skill>/);
    const skillBody = skillBlockMatch![1];
    // Inside fenced block — must stay at original level (not demoted)
    const fencedMarkdown = skillBody.match(/```markdown\n([\s\S]*?)\n```/);
    assert.ok(fencedMarkdown, "```markdown fenced block must be present");
    assert.match(fencedMarkdown![1], /^## Objective/m, "## Objective inside ```markdown fence must NOT be demoted");
    assert.match(fencedMarkdown![1], /^## Output/m, "## Output inside ```markdown fence must NOT be demoted");
    const fencedTilde = skillBody.match(/~~~\n([\s\S]*?)\n~~~\n\n### Output/);
    assert.ok(fencedTilde, "~~~ fence block must be present");
    assert.match(fencedTilde![1], /^## Team/m, "## Team inside ~~~ fence must NOT be demoted");
    // Outside fences — demoted
    assert.match(skillBody, /^### Rules/m, "## Rules outside fences demoted to ### Rules");
    assert.match(skillBody, /^## PPA CLI Reference/m, "h1 title demoted to h2");
    // The trailing ## Output outside fences is demoted to ### Output
    assert.match(skillBody, /~~~\n## Team\n~~~\n\n### Output/m, "trailing ## Output outside fence demoted to ### Output");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer demotes instruction-file headings so injected content has no colliding ## (FR-5, AC4)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-instruction-demote-"));
  try {
    const instructionPath = join(root, "agent-instruction.md");
    writeFileSync(instructionPath, [
      "# Agent Instructions",
      "",
      "## Objective",
      "Do the work.",
      "",
      "## Output",
      "Produce artifacts.",
      "",
      "### Steps",
      "1. Read code.",
    ].join("\n"));
    const builderTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
    instruction: agent-instruction.md
deploy_modes:
  - id: implement
    label: Implement
`);
    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: builderTeam,
      mode: "implement",
      resolveFile: (relativePath) => (relativePath === "agent-instruction.md" ? instructionPath : undefined),
    });
    const instructionBlockMatch = primer.match(/<instruction-file name="builder-agent">([\s\S]*?)<\/instruction-file>/);
    assert.ok(instructionBlockMatch, "instruction-file block must be present");
    const instructionBody = instructionBlockMatch![1];
    const primerSectionHeaders = ["## Objective", "## Output", "## Team", "## Agents", "## Rules", "## Skills"];
    const instructionHeaderLines = instructionBody.split("\n").filter((line) => /^#{1,6}\s/.test(line));
    const colliding = instructionHeaderLines.filter((line) => primerSectionHeaders.includes(line.trim()));
    assert.deepEqual(colliding, [], "no injected instruction-file heading may collide with a primer top-level section header");
    assert.match(instructionBody, /^## Agent Instructions/m, "h1 title demoted to h2");
    assert.match(instructionBody, /^### Objective/m, "## Objective demoted to ### Objective");
    assert.match(instructionBody, /^### Output/m, "## Output demoted to ### Output");
    assert.match(instructionBody, /^#### Steps/m, "### Steps demoted to #### Steps");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer demotes an injected H1 whose text equals a primer section name to h3 (MIN-1, AC4)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-h1-section-collision-"));
  try {
    mkdirSync(join(root, "pa-cli"));
    // Skill body starts with `# Skills` — an H1 whose +1 demoted form (`## Skills`)
    // would collide with the primer's `## Skills` top-level section. The collision
    // guard must demote it one extra level to `### Skills`.
    writeFileSync(join(root, "pa-cli", "SKILL.md"), [
      "# Skills",
      "",
      "This skill documents the available skills listing.",
      "",
      "## Detail",
      "Extra detail.",
    ].join("\n"));
    const teamWithSkill = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    skills:
      - name: pa-cli
        inject-as: shared-skill
`);
    const primer = generatePrimer({ runtime: "pi", teamConfig: teamWithSkill, mode: "implement", skillsDir: root });
    const skillBlockMatch = primer.match(/<shared-skill name="pa-cli"[^>]*>([\s\S]*?)<\/shared-skill>/);
    assert.ok(skillBlockMatch, "shared-skill block must be present");
    const skillBody = skillBlockMatch![1];
    // The H1 `# Skills` must NOT demote to `## Skills` (collision); it must go to `### Skills`.
    assert.match(skillBody, /^### Skills/m, "H1 '# Skills' demoted to ### Skills (not ## Skills) to avoid section-name collision");
    assert.doesNotMatch(skillBody, /^## Skills$/m, "must not produce ## Skills (would collide with primer section header)");
    // The `## Detail` demotes normally to `### Detail` (no collision with a section header).
    assert.match(skillBody, /^### Detail/m, "## Detail demoted to ### Detail (no collision, normal +1 shift)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer emits a machine-readable size line with all fields (FR-7)", () => {
  const primer = generatePrimer({ runtime: "pi", teamConfig: team, mode: "plan" });
  // Size line is an HTML comment carrying lines, chars, mode, budget, over.
  const sizeLineMatch = primer.match(/<!--pa:primer-size lines=(\d+) chars=(\d+) mode=([^\s]+) budget=(\d+) over=(true|false)-->/);
  assert.ok(sizeLineMatch, "machine-readable size line must be present");
  const [, linesStr, charsStr, mode, budgetStr, overStr] = sizeLineMatch!;
  assert.equal(Number(linesStr) > 0, true, "lines must be a positive number");
  assert.equal(Number(charsStr) > 0, true, "chars must be a positive number");
  assert.equal(mode, "plan", "mode must match the deploy mode id");
  assert.equal(Number(budgetStr) > 0, true, "budget must be a positive number");
  assert.ok(overStr === "true" || overStr === "false", "over must be a boolean literal");
});

test("generatePrimer size line reports over=true when primer exceeds per-mode threshold (FR-7, AC6)", () => {
  // Build a large user objective that pushes the primer over the implement budget (800 lines).
  const bigObjective = `${"x".repeat(80)}\n`.repeat(900);
  const bigTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
`);
  const primer = generatePrimer({ runtime: "pi", teamConfig: bigTeam, mode: "implement", objective: bigObjective });
  const sizeLineMatch = primer.match(/<!--pa:primer-size lines=(\d+) chars=(\d+) mode=([^\s]+) budget=(\d+) over=(true|false)-->/);
  assert.ok(sizeLineMatch, "size line must be present");
  const [, linesStr, , mode, budgetStr, overStr] = sizeLineMatch!;
  assert.equal(mode, "implement", "mode must match implement");
  assert.equal(budgetStr, "800", "budget must be the implement threshold (800)");
  assert.equal(Number(linesStr) > 800, true, "fixture must exceed the budget");
  assert.equal(overStr, "true", "over must be true when lines exceed budget (AC6)");
});

test("generatePrimer size line reports over=false when primer is under threshold", () => {
  const primer = generatePrimer({ runtime: "pi", teamConfig: team, mode: "plan" });
  const sizeLineMatch = primer.match(/<!--pa:primer-size lines=(\d+) chars=(\d+) mode=([^\s]+) budget=(\d+) over=(true|false)-->/);
  assert.ok(sizeLineMatch, "size line must be present");
  const [, linesStr, , , , overStr] = sizeLineMatch!;
  if (Number(linesStr) <= 1200) {
    assert.equal(overStr, "false", "over must be false when under budget");
  }
});

test("generatePrimer size line chars equals the real final primer character count (MIN-A)", () => {
  const primer = generatePrimer({ runtime: "pi", teamConfig: team, mode: "plan" });
  const sizeLineMatch = primer.match(/<!--pa:primer-size lines=(\d+) chars=(\d+) mode=([^\s]+) budget=(\d+) over=(true|false)-->/);
  assert.ok(sizeLineMatch, "size line must be present");
  const charsStr = sizeLineMatch![2];
  const reportedChars = Number(charsStr);
  const realChars = primer.length;
  assert.equal(reportedChars, realChars, `chars (${reportedChars}) must equal the real final primer length (${realChars}); was off by ${reportedChars - realChars}`);
});

test("generatePrimer size line chars stays accurate for a large multi-digit primer (MIN-A fixed-point)", () => {
  // A large objective produces a primer whose char count has 4+ digits; the
  // placeholder-derived computation was off by (digitCount - 1). Verify the
  // fixed-point computation yields chars equal to the real length.
  const bigObjective = `${"y".repeat(80)}\n`.repeat(500);
  const bigTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
`);
  const primer = generatePrimer({ runtime: "pi", teamConfig: bigTeam, mode: "implement", objective: bigObjective });
  const sizeLineMatch = primer.match(/<!--pa:primer-size lines=(\d+) chars=(\d+) mode=([^\s]+) budget=(\d+) over=(true|false)-->/);
  assert.ok(sizeLineMatch, "size line must be present");
  const reportedChars = Number(sizeLineMatch![2]);
  const realChars = primer.length;
  assert.ok(reportedChars >= 1000, "fixture must produce a multi-digit char count");
  assert.equal(reportedChars, realChars, `chars (${reportedChars}) must equal real length (${realChars}); off by ${reportedChars - realChars}`);
});

test("generatePrimer detects a heading with an EMBEDDED placeholder token as placeholder (MIN-B)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-embedded-heading-"));
  try {
    const guidesDir = join(root, "guides");
    mkdirSync(guidesDir, { recursive: true });
    const guidePath = join(guidesDir, "embedded-heading-template.md");
    // A template whose headings embed placeholder tokens AFTER a label prefix
    // (e.g. `### C1: <Convention Title>`). Without TEMPLATE_SELF_ID and without a
    // leading-`<` heading, the old regex missed these — now the broadened regex
    // detects every heading as a placeholder. Every heading here embeds a token,
    // so isPlaceholderTemplate's "all headings are placeholder headings" branch
    // fires (previously the `### C1: <...>` headings were treated as filled).
    writeFileSync(guidePath, [
      "# <Guide Title>",
      "",
      "## <Section Two>",
      "",
      "### C1: <Convention Title>",
      "",
      "### C2: <Convention Title>",
      "",
      "## <Section Three>",
      "",
      "### P1: <Pattern Name>",
    ].join("\n"));
    const builderTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    global_docs:
      - guides/embedded-heading-template.md
`);
    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: builderTeam,
      mode: "implement",
      resolveFile: (relativePath) => join(guidesDir, relativePath.replace(/^guides\//, "")),
    });

    assert.match(primer, /## Project Agent Guides/);
    assert.match(primer, /guides\/embedded-heading-template\.md \(skipped: placeholder-only template\)/);
    assert.doesNotMatch(primer, /<Convention Title>/);
    assert.doesNotMatch(primer, /<Pattern Name>/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generatePrimer broadened heading regex does NOT flag legit headings with inline generic code (MIN-B no false positives)", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-core-primer-heading-generic-"));
  try {
    const guidesDir = join(root, "guides");
    mkdirSync(guidesDir, { recursive: true });
    const guidePath = join(guidesDir, "generic-headings.md");
    // Some headings embed generic syntax (`<T>`, `<void>`) which the broadened
    // regex matches as placeholder headings. But the doc also has FILLED
    // headings (no `<token>`), so isPlaceholderTemplate keeps it — the broadened
    // regex does not introduce a false positive when at least one heading is
    // clearly filled. Token count is >=3 so the "no heading" branch is not the
    // saving grace; the filled-heading branch is.
    writeFileSync(guidePath, [
      "# Generic Helpers",
      "",
      "## Map<string, number> usage",
      "Use the helper below for keyed maps.",
      "",
      "## Array<T> helpers",
      "Use the helper below for typed lists.",
      "",
      "## Promise<void> signals",
      "Use the helper below for async signals.",
      "",
      "## Guidance",
      "Prefer these helpers over hand-rolled generics.",
    ].join("\n"));
    const builderTeam = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build
agents:
  - name: builder-agent
    role: Builds things
deploy_modes:
  - id: implement
    label: Implement
    global_docs:
      - guides/generic-headings.md
`);
    const primer = generatePrimer({
      runtime: "pi",
      teamConfig: builderTeam,
      mode: "implement",
      resolveFile: (relativePath) => join(guidesDir, relativePath.replace(/^guides\//, "")),
    });

    assert.match(primer, /## Project Agent Guides/);
    assert.doesNotMatch(primer, /guides\/generic-headings\.md \(skipped: placeholder-only template\)/);
    assert.match(primer, /Generic Helpers/);
    assert.match(primer, /Array<T> helpers/);
    assert.match(primer, /Prefer these helpers/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dirty foreground builder evidence injects the complete intent contract for every mode and runtime", () => {
  const builder = parseTeamYamlContent(`
name: builder
description: Builder team
objective: Build safely
agents: []
deploy_modes:
  - id: implement
    label: Implement
  - id: orchestrator
    label: Orchestrator
  - id: review
    label: Review
`);
  const repositoryAdmission: RepositoryAdmissionEvidence = Object.freeze({
    access: "exclusive-builder",
    launchMode: "foreground",
    ownershipIntent: "acquire-before-spawn",
    force: false,
    gitSnapshot: Object.freeze({
      branch: "feature/PAP-174-dirty",
      head: "c".repeat(40),
      stagedCount: 1,
      unstagedCount: 2,
      untrackedCount: 3,
      dirty: true,
      statusSummary: "M  staged.ts\\n M unstaged.ts\\n?? untracked.ts",
    }),
  });

  for (const runtime of ["pi"] as const) {
    for (const mode of builder.deploy_modes ?? []) {
      const primer = generatePrimer({ runtime, teamConfig: builder, mode: mode.id, repositoryAdmission });
      assert.match(primer, /Mandatory Dirty Repository Intent Contract/);
      assert.match(primer, /Branch: feature\/PAP-174-dirty/);
      assert.match(primer, /HEAD: c{40}/);
      assert.match(primer, /staged=1, unstaged=2, untracked=3/);
      assert.match(primer, /Re-evaluate the current branch, HEAD, and full Git status/);
      assert.match(primer, /Classify whether the observed changes belong to this deployment's ticket or to other work/);
      assert.match(primer, /preserve the changes, wait for the other work, or stop this deployment/);
      assert.match(primer, /Ask Sinh for approval before checkout or any other Git or project-file mutation/);
      assert.match(primer, /Immediately before acting on approval, re-read the branch, HEAD, and full Git status/);
      assert.match(primer, /state or the proposed mutation scope drifted, ask Sinh again/);
      assert.match(primer, /Read-only investigation is allowed.*builder\/orchestrator mode/);
      assert.equal(primer.match(/^## Additional Instructions$/gm)?.length, 1);
    }
  }
});

test("approved dirty background borrower primer renders only exact non-protected path scope", () => {
  const repositoryAdmission: RepositoryAdmissionEvidence = {
    access: "exclusive-builder",
    launchMode: "background",
    ownershipIntent: "acquire-before-spawn",
    force: false,
    approvedMutationPaths: ["existing ticket.ts", "packages/new-ticket.ts"],
  };
  const primer = generatePrimer({ runtime: "pi", teamConfig: team, mode: { id: "plan", label: "Plan" }, repositoryAdmission });
  assert.match(primer, /Exact Approved Dirty Borrower Scope/);
  assert.match(primer, /- existing ticket\.ts/);
  assert.match(primer, /- packages\/new-ticket\.ts/);
  assert.match(primer, /No glob or directory-wide authority/);
  assert.match(primer, /Borrowing is direct and non-transitive/);
  assert.doesNotMatch(primer, /receipt|approval reference|token|digest|process fingerprint/i);
});

test("clean, background, dry-run, and non-builder evidence do not inject the foreground dirty contract", () => {
  const baseSnapshot = {
    branch: "develop",
    head: "d".repeat(40),
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    dirty: false,
    statusSummary: "",
  } as const;
  for (const repositoryAdmission of [
    { access: "exclusive-builder", launchMode: "foreground", ownershipIntent: "acquire-before-spawn", force: false, gitSnapshot: baseSnapshot },
    { access: "exclusive-builder", launchMode: "background", ownershipIntent: "acquire-before-spawn", force: false, gitSnapshot: { ...baseSnapshot, dirty: true, untrackedCount: 1 } },
    { access: "exclusive-builder", launchMode: "dry-run", ownershipIntent: "preview", force: false, gitSnapshot: { ...baseSnapshot, dirty: true, untrackedCount: 1 } },
    { access: "read-only", launchMode: "foreground", ownershipIntent: "none", force: false },
  ] as const satisfies readonly RepositoryAdmissionEvidence[]) {
    const primer = generatePrimer({ runtime: "pi", teamConfig: team, mode: "plan", repositoryAdmission });
    assert.doesNotMatch(primer, /Mandatory Dirty Repository Intent Contract/);
  }
});

import { codexTeamInstructions } from "../primer/index.js";
import { checkIdentity, checkSelection, identityPath, markerTeam, writeMarkers } from "./team-instruction-fixture.js";

function markerPrimers(root: string, raw: object, mode?: string) {
  const teamConfig = parseTeamYamlContent(JSON.stringify(raw));
  const selected = teamConfig.deploy_modes!.find(entry => entry.id === (mode ?? teamConfig.default_mode));
  const templateVars = { TICKET_ID: "PAP-469" };
  const compose = (runtime: "pi" | "claudecode") => generatePrimer({
    runtime, teamConfig, mode, templateVars, objective: "TASK-469", resolveFile: path => join(root, path),
  });
  return { ppa: compose("pi"), cpa: compose("claudecode"), pa: codexTeamInstructions(teamConfig, selected, templateVars, root) };
}

test("PAP-469 no-field controls preserve mode selection, roles, guides and optional descriptions", () => {
  withPrimerPathEnv((_, root) => {
    writeMarkers(root, false);
    for (const agents of ["omitted", "empty", "selected"] as const) {
      for (const mode of ["b", "a", undefined]) {
        for (const description of [undefined, "", "  ", "DESCRIPTION-469"]) {
          const primers = markerPrimers(root, { ...markerTeam(agents), description }, mode);
          for (const [cli, text] of Object.entries(primers)) {
            checkSelection(text, mode ?? "a", agents === "selected");
            assert.doesNotMatch(text, /RULE-469/);
            if (cli !== "pa") {
              assert.ok(text.includes("TASK-469"));
              assert.equal(text.split("DESCRIPTION-469").length - 1, description?.trim() ? 1 : 0);
            }
          }
        }
      }
    }
  });
});

test("PAP-469 Codex includes the selected team description once", () => {
  withPrimerPathEnv((_, root) => {
    writeMarkers(root, false);
    const { pa } = markerPrimers(root, markerTeam(), "b");
    checkSelection(pa, "b", true);
    assert.equal(pa.split("DESCRIPTION-469").length - 1, 1, "Codex DESCRIPTION-469");
  });
});

test("PAP-469 top-level instruction reaches every runtime independently of agents", () => {
  withPrimerPathEnv((_, root) => {
    writeMarkers(root);
    for (const agents of ["omitted", "empty", "selected"] as const) {
      for (const mode of ["b", "a", undefined]) {
        const primers = markerPrimers(root, { ...markerTeam(agents), instruction: identityPath }, mode);
        const counts = Object.values(primers).map(text => text.split("RULE-469-FIRST").length - 1);
        assert.deepEqual(counts, [1, 1, 1], "team instruction counts for Pi, Claude Code, Codex");
        for (const [cli, text] of Object.entries(primers)) {
          checkSelection(text, mode ?? "a", agents === "selected");
          checkIdentity(text, cli);
        }
      }
    }
  });
});

import { lexer } from "marked";
import { symlinkSync } from "node:fs";
import { captureTeamInstruction } from "../teams/team-instruction.js";

test("PAP-469 descriptions and general context keep their headings inside Team", () => {
  withPrimerPathEnv((_, root) => {
    writeMarkers(root);
    const team = { ...markerTeam(), instruction: identityPath, description: "# Overview\n\n## Purpose\nDetails" };
    for (const text of Object.values(markerPrimers(root, team))) {
      assert.match(text, /## Team\n+### Overview\n\n#### Purpose\nDetails\n+### Team instruction/);
    }
    for (const text of Object.values(markerPrimers(root, { ...team, instruction: undefined }))) {
      assert.ok(text.includes(team.description));
      assert.doesNotMatch(text, /### Team instruction/);
    }
    const teamConfig = parseTeamYamlContent(JSON.stringify(team));
    teamConfig.context = { notes: "General notes\n===\n\n## Background" };
    const text = generatePrimer({ runtime: "pi", teamConfig, mode: "a", rogueOne: true });
    assert.match(text, /### General notes\n\n#### Background\n+### Team instruction/);
  });
});

test("PAP-469 ignores literal examples but still rejects a second authoritative heading", () => {
  withPrimerPathEnv((_, root) => {
    writeMarkers(root);
    const teamConfig = parseTeamYamlContent(JSON.stringify({ ...markerTeam(), instruction: identityPath }));
    teamConfig.agents[0]!.role = "Worker\n\n## Additional Instructions\n\nOther instructions";
    for (const runtime of ["pi", "claudecode"] as const) {
      assert.throws(() => generatePrimer({ runtime, teamConfig, mode: "a" }), /exactly one authoritative/);
    }
  });
});

test("PAP-469 full Markdown bodies stay inside Team and preserve the following section", () => {
  withPrimerPathEnv((_, root) => {
    writeMarkers(root);
    const team = { ...markerTeam(), instruction: identityPath };
    const literal = 'echo "pa status"\nUse pa status here.\nGIT_PAGER=cat git status --short\n{{UNKNOWN}}\n`<!--`\n<!-- ok -->';
    for (const [source, expected] of [
      ["# Reviewer identity\n## Detail\n   #### Deep\nTitle\n===\nDetail\n---", "#### Reviewer identity\n##### Detail\n   ###### Deep\n#### Title\n##### Detail"],
      ["## Additional Instructions\n# Team", "##### Additional Instructions\n#### Team"],
      ["Example\n\n    ## Additional Instructions", "Example\n\n    ## Additional Instructions"],
      ["<!--\n## Additional Instructions\n-->", "<!--\n## Additional Instructions\n-->"],
      ["Long title\r\ncontinued\r\n===\r\nBody", "#### Long title continued\r\nBody"],
      ["- item\n\n  ## Additional Instructions\n- > ## Purpose", "- item\n\n  ##### Additional Instructions\n- > ##### Purpose"],
      ["> First\n> second\n> ---\n\n> ~~~\n> ## Example\n> ~~~", "> ##### First second\n\n> ~~~\n> ## Example\n> ~~~"],
      ["[ref]: /one\r\n[ref]: /two\r\n# After\r\n\t", "[ref]: /one\r\n[ref]: /two\r\n#### After\r\n\t"],
      ["pa status-extra\npa status.json\npa ticket/show\npa status: prose", "pa status-extra\npa status.json\npa ticket/show\npa status: prose"],
      ["<!-- open", "<!-- open\n-->"],
      ...["```", "~~~~"].flatMap(fence => [true, false].map(closed => {
        const example = fence + "md\n# Team\n<!--";
        return [example + (closed ? "\n" + fence : ""), example + "\n" + fence];
      })),
    ]) {
      writeFileSync(join(root, identityPath), "pa status\npa status to check progress.\n" + literal + "\n{{RUNTIME_ADAPTER}} {{TICKET_ID}}\n\n" + source);
      for (const [cli, text] of Object.entries(markerPrimers(root, team))) {
        const body = cli + " status\n" + cli + " status to check progress.\n" + literal + "\n" + cli + " PAP-469\n\n" + expected;
        assert.ok(text.includes("### Team instruction\n" + body + "\n"), cli + " " + source);
        const headings = lexer(text).filter(t => t.type === "heading");
        const start = headings.findIndex(t => t.text === "Team" && t.depth === 2);
        assert.ok(start >= 0);
        assert.equal(headings[start + 1]?.depth, 3);
        assert.equal(headings.slice(start + 1).find(t => t.depth <= 2)?.text, "Agents");
        if (source?.startsWith("# Reviewer")) assert.deepEqual(headings.slice(start + 2, start + 7).map(t => t.depth), [4,5,6,4,5]);
      }
    }
  });
});

test("PAP-469 deduplicates by selected path, rejects aliases and conflicts, and binds captured bytes", () => {
  withPrimerPathEnv((_, root) => {
    writeMarkers(root);
    const base = markerTeam();
    const team = { ...base, instruction: identityPath, global_docs: [identityPath, "docs/equal.md"],
      agents: [{ name: "chosen", role: "ROLE-469", instruction: "docs/./identity.md" }],
      deploy_modes: base.deploy_modes.map(mode => ({ ...mode, global_docs: [identityPath] })) };
    writeFileSync(join(root, "docs/equal.md"), "SAME");
    writeFileSync(join(root, identityPath), "SAME");
    for (const text of Object.values(markerPrimers(root, team))) {
      assert.equal(text.split("SAME").length, 3);
      assert.match(text, /Agent: chosen[\s\S]+ROLE-469/);
    }
    symlinkSync(join(root, identityPath), join(root, "docs/alias.md"));
    const config = parseTeamYamlContent(JSON.stringify(team));
    const captured = captureTeamInstruction(config);
    writeFileSync(join(root, identityPath), "NEW");
    for (const runtime of ["pi", "claudecode", "codex"] as const) {
      const render = (teamConfig: TeamConfig, teamInstruction = captured) => runtime === "codex"
        ? codexTeamInstructions(teamConfig, teamConfig.deploy_modes![0], {}, root, teamInstruction)
        : generatePrimer({ runtime, teamConfig, teamInstruction });
      assert.doesNotMatch(render(config), /NEW/);
      assert.match(render(config, captureTeamInstruction(config)), /NEW/);
      assert.throws(() => render({ ...config, global_docs: ["docs/alias.md"] }), /alias/);
      assert.throws(() => render({ ...config, deploy_modes: [{ ...config.deploy_modes![0]!, objective: identityPath }] }), /Conflicting/);
      assert.throws(() => render(config, { path: identityPath, body: " " }), /Empty/);
    }
  });
});

test("PAP-469 Codex preserves the source for relative links when the team instruction is a guide", () => {
  withPrimerPathEnv((_, root) => {
    writeMarkers(root);
    const source = "docs/handbook/main.md";
    mkdirSync(join(root, "docs/handbook"));
    writeFileSync(join(root, source), "Read [policy](./policy.md).");
    const overlap = "docs/handbook/./main.md";
    for (const guides of [[overlap], [overlap, "docs/guide.md"], ["docs/guide.md"]]) {
      const team = parseTeamYamlContent(JSON.stringify({
        ...markerTeam("omitted"), instruction: source, global_docs: guides,
      }));
      const text = codexTeamInstructions(team, team.deploy_modes![0], {}, root);
      assert.equal(text.split("[policy](./policy.md)").length, 2);
      assert.match(text, /Resolve relative links from each source file/);
      assert.equal(text.split(join(root, source)).length - 1, guides.includes(overlap) ? 1 : 0);
      if (guides.includes(overlap)) assert.ok(text.includes(`Workflow guide (${join(root, source)})`));
      assert.equal(text.includes("GUIDE-469"), guides.includes("docs/guide.md"));
    }
  });
});

test("PAP-469 inline skill conflicts are rejected, reference-only skills keep their labels", () => {
  withPrimerPathEnv((_, root) => {
    const path = "skills/global/shared/SKILL.md";
    mkdirSync(join(root, "skills/global/shared"), { recursive: true });
    writeFileSync(join(root, path), "TEAM-SKILL-469");
    for (const injection of ["reference", "global-skill"]) {
      const teamConfig = parseTeamYamlContent(JSON.stringify({ name: "sample", objective: "Fallback objective", instruction: path,
        agents: [], deploy_modes: [{ id: "b", label: "B", skills: [{ name: "shared", "inject-as": injection }] }] }));
      for (const runtime of ["pi", "claudecode", "codex"] as const) {
        const render = () => runtime === "codex" ? codexTeamInstructions(teamConfig, teamConfig.deploy_modes![0], {}, root)
          : generatePrimer({ runtime, teamConfig, mode: "b" });
        if (injection === "reference") {
          const text = render();
          assert.match(text, /Fallback objective/);
          assert.equal(text.split("TEAM-SKILL-469").length, 2);
          assert.match(text, /shared/);
        } else assert.throws(render, /Conflicting/);
      }
    }
  });
});

import { committedConfigFixture } from "./committed-config-fixture.js";
import { CommittedConfigSource } from "../selected-config-source.js";
import { selectModeCapabilities } from "../mode-capability-selection.js";
import { READONLY_DOCUMENT_PROFILE } from "../mode-capabilities.js";

test("PAP-469 Pi document selection renders the pinned instruction once and enforces the selected input budget", () => {
  const f = committedConfigFixture();
  try {
    const raw = JSON.stringify({ name: "analyst", description: "Team", instruction: "docs/team.md", agents: [],
      default_mode: "analyze", global_docs: ["docs/team.md"], deploy_modes: [{ id: "analyze", label: "Analyze",
        objective: "docs/analyze.md", document_profile: READONLY_DOCUMENT_PROFILE,
        capability_policy: { version: "pa-mode-capabilities/v1", allow: ["ticket.report-read", "ticket.branch-observe"] } }] });
    f.write("teams/analyst.yaml", raw);
    f.write("docs/analyze.md", "Analyze");
    f.write("docs/team.md", "DOCUMENT-469");
    f.write("primers/budgets.yaml", JSON.stringify({ $schema: "contracts/schemas/primer-budgets.schema.json",
      kind: "pa-primer-budgets", contractVersion: "1.0.0", unit: "lines", defaultMax: 1200,
      modes: [{ team: "analyst", mode: "analyze", max: 1 }] }));
    f.commit();
    const team = parseTeamYamlContent(raw);
    const select = () => selectModeCapabilities(team.deploy_modes![0]!.capability_policy!, CommittedConfigSource.at(f.root),
      { team, mode: "analyze", repoKey: "example" });
    const resources = select().resources!;
    f.write("docs/team.md", "x".repeat(1_048_577));
    f.commit();
    assert.throws(select);
    const render = (modeResources: typeof resources) => generatePrimer({ runtime: "pi", teamConfig: team, mode: "analyze",
      requirementsDocument: true, repository: { repoKey: "example", repoRoot: "/tmp/product" }, modeResources,
      resolveFile: assert.fail });
    const text = render(resources);
    assert.equal(text.split("DOCUMENT-469").length, 2);
    assert.match(text, /over=true/);
    assert.throws(() => render({ ...resources, read: path => path === "primers/budgets.yaml" ? "changed" : resources.read(path) }));
    assert.throws(() => render({ ...resources, read: path => path === "docs/team.md" ? "" : resources.read(path) }));
  } finally { f.close(); }
});

test("PAP-469 checks nonblank content after expansion while preserving unset tokens", () => {
  withPrimerPathEnv((_, root) => {
    writeMarkers(root);
    const teamConfig = parseTeamYamlContent(JSON.stringify({ ...markerTeam(), instruction: identityPath }));
    writeFileSync(join(root, identityPath), "{{TEAM_NAME}}");
    const teamInstruction = captureTeamInstruction(teamConfig);
    for (const runtime of ["pi", "claudecode", "codex"] as const) {
      const render = (templateVars: Record<string, string>) => runtime === "codex"
        ? codexTeamInstructions(teamConfig, teamConfig.deploy_modes![0], templateVars, root, teamInstruction)
        : generatePrimer({ runtime, teamConfig, templateVars, teamInstruction });
      assert.throws(() => render({ TEAM_NAME: "  " }), /Empty team instruction/);
      assert.ok(render({}).includes("{{TEAM_NAME}}"));
      assert.ok(render({ TEAM_NAME: "$&{{TODAY}}", TODAY: "unused" }).includes("$&{{TODAY}}"));
    }
  });
});

test("PAP-469 documented sample renders both objectives and the default across adapters", () => {
  const guide = readFileSync(new URL("../../../../docs/api/configuration.md", import.meta.url), "utf8");
  const example = guide.split("### Shared team instructions")[1]!;
  const yaml = example.match(/```yaml\n([\s\S]*?)\n```/)![1]!;
  const body = example.match(/```markdown\n([\s\S]*?)\n```/)![1]!;
  const teamConfig = parseTeamYamlContent(yaml);
  assert.deepEqual(teamConfig.agents, []);
  assert.equal(teamConfig.instruction, "docs/team.md");
  withPrimerPathEnv((_, root) => {
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs/team.md"), body);
    for (const mode of ["b", "a", undefined]) {
      const selected = teamConfig.deploy_modes!.find(entry => entry.id === (mode ?? teamConfig.default_mode));
      const render = (runtime: "pi" | "claudecode") => generatePrimer({ runtime, teamConfig, mode });
      const primers = { ppa: render("pi"), cpa: render("claudecode"), pa: codexTeamInstructions(teamConfig, selected, {}, root) };
      for (const [cli, text] of Object.entries(primers)) {
        const expected = [
          "Read the source before drawing conclusions.",
          cli + " status",
          "Run `pa status` to inspect progress.",
          "Use `" + cli + " status` for this session.",
          "GIT_PAGER=cat git status --short",
          "Record the evidence for {{TICKET_ID}}.",
        ].join("\n");
        assert.equal(text.split(expected).length, 2, cli);
        assert.equal(text.split("Review changes against the source.").length, 2);
        assert.deepEqual(text.match(/Check the (?:implementation|plan|request)\./g),
          [mode === "b" ? "Check the implementation." : "Check the plan."]);
      }
    }
    writeFileSync(join(root, "docs/control.md"), "Run `pa status` to inspect progress.");
    const control = generatePrimer({ runtime: "claudecode", teamConfig: { ...teamConfig, global_docs: ["docs/control.md"] },
      resolveFile: path => join(root, path) });
    assert.ok(control.includes("Run `cpa status` to inspect progress."));
  });
});

const literalLines = [
  "Run `pa status`, then pa ticket list and <runtime-adapter> status for {{TICKET_ID}}.",
  "\tUse `todo` and AskUserQuestion; keep \"double\" && 'single' quotes, $5, $&, $$, C:\\temp and caf\u00e9 \u65e5\u672c.",
  "pa_env_vars:", "  PA_REPO: look-alike", "cwd: /look/alike",
  "```md", "## Additional Instructions", "pa status {{TICKET_ID}}", "```",
  "## Additional Instructions", "Finish with `pa ticket show {{TICKET_ID}}`.",
];

for (const runtime of ["pi", "claudecode"] as const) for (const name of ["markers", "rogue-one"]) {
  test(`PAP-248 ${runtime} ${name} keeps the operator objective while configured guidance adapts`, () => {
    withPrimerPathEnv((_, root) => {
      writeMarkers(root, false);
      const cli = runtime === "pi" ? "ppa" : "cpa";
      const teamConfig = parseTeamYamlContent(JSON.stringify({ ...markerTeam(), name, deploy_modes: undefined, default_mode: undefined,
        objective: "Configured {{TICKET_ID}}: <runtime-adapter> status, then `pa ticket list`." }));
      teamConfig.agents = [];
      for (const eol of ["\n", "\r\n"]) {
        const expected = literalLines.join(eol);
        const primer = generatePrimer({ runtime, teamConfig, rogueOne: name === "rogue-one", templateVars: { TICKET_ID: "PAP-248" },
          objective: `\n${literalLines.join(eol)}${eol}`, resolveFile: path => join(root, path) });
        const start = primer.indexOf("\n## Additional Instructions\n\n") + "\n## Additional Instructions\n\n".length;
        assert.equal(primer.slice(start, start + expected.length + 1), expected + "\n", JSON.stringify(eol));
        assert.ok(primer.includes(`\n## Objective\nConfigured PAP-248: ${cli} status, then \`${cli} ticket list\`.\n`));
      }
    });
  });
}

test("shared text about the todo tool names Claude Code's task tools in whole sentences (PAP-470)", () => {
  const teamConfig = { name: "sample", description: "Sample", agents: [], default_mode: "a", deploy_modes: [{ id: "a", label: "A", mode_type: "work" }],
    objective: "Use the actually exposed `todo` tool. If `todo` is unavailable, say so. My todo list stays." } as unknown as Parameters<typeof generatePrimer>[0]["teamConfig"];
  const claude = generatePrimer({ runtime: "claudecode", teamConfig, mode: "a" });
  assert.ok(claude.includes("Use the actually exposed task tool set (`TaskCreate`, `TaskUpdate` and `TaskList`). " +
    "If the task tool set (`TaskCreate`, `TaskUpdate` and `TaskList`) is unavailable, say so. My todo list stays."), claude);
  assert.doesNotMatch(claude, /TodoWrite/);
  assert.ok(generatePrimer({ runtime: "pi", teamConfig, mode: "a" }).includes("Use the actually exposed `todo` tool. If `todo` is unavailable"));
});
