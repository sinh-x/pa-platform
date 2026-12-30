import type { DeployMode, SkillEntry, TeamConfig, TrackedRuntimeName } from "../../types.js";
import { hosts, launchTypes, requireGuidance, type LaunchType } from "./guides.js";
import { choice, fields, hex, id, list, locator, object, oneOf, optional, own, parse, requireSelection, sha, text, TrackedSelectionError, type SourceReader } from "./source.js";

const catalog = "hooks/default-selection.json";
const groupSource = "skills/default-selection.yaml";
const mapping = { pi: "pi-paths", claudecode: "claude-plugin", codex: "codex-reference" };
const ticketHeadings = { pi: "Pi", claudecode: "Claude Code", codex: "Codex" };
const ticketCommands = { pi: "ppa", claudecode: "cpa", codex: "pa" };
const taskPhrase = "the actually exposed `todo` tool";
const taskPhrases = {
  pi: taskPhrase,
  claudecode: "the actually exposed task tool set (`TaskCreate` and `TaskUpdate`, or `TodoWrite` when available)",
  codex: "the admitted tracked task commands (`cxpa task`) where available",
};
const levels = ["team", "mode", "operator"] as const;
type Level = typeof levels[number];
const skillIntents = ["reference", "global-skill", "shared-skill"] as const;
const heading = (value: unknown): value is string => typeof value === "string" && /^[\w .-]{1,100}$/.test(value);

function section(source: string, name: string) {
  // Keep the original paragraph separators for exact projection from the pinned file.
  const lines = source.split("\n");
  const indexes = lines.flatMap((line, index) => line.replace(/\r$/, "") === `## ${name}` ? [index] : []);
  requireSelection(indexes.length === 1);
  const start = indexes[0]! + 1;
  const end = lines.findIndex((line, index) => index >= start && /^#{1,2} /.test(line));
  const body = lines.slice(start, end < 0 ? undefined : end).join("\n").trim();
  requireSelection(body);
  return body;
}

export function readResources(read: SourceReader, pin: string, team: TeamConfig, mode: DeployMode, host: TrackedRuntimeName, launch: LaunchType, operator?: unknown) {
  const config = fields(parse(read("launch-selection.yaml", pin)), ["schemaVersion", "scope", "status", "startupBudget", "sources", "hosts", "resources", "defaults", "teams", "modes", "compatibility"]);
  requireSelection(config.schemaVersion === "pa-launch-selection/v1" && config.scope === "ordinary-tracked" && config.status === "staged");
  const budget = fields(config.startupBudget, ["targetBytes", "ceilingBytes"]);
  requireSelection(budget.targetBytes === 16384 && budget.ceilingBytes === 32768);
  const sources = fields(config.sources, ["teams", "guidePairs", "skillGroups"]);
  requireSelection(sources.teams === "teams" && sources.guidePairs === "launch-guide-pairs.yaml");
  const operating = fields(fields(sources.skillGroups, ["operating"]).operating, ["path", "field", "intent"]);
  requireSelection(operating.path === groupSource && operating.field === "skills" && operating.intent === "reference");
  const hostsMap = fields(config.hosts, [...hosts]);
  for (const runtime of hosts) {
    const mapped = fields(hostsMap[runtime], ["mapping", "launchTypes"]);
    requireSelection(mapped.mapping === mapping[runtime] && list(mapped.launchTypes, oneOf(launchTypes)).length === 2);
  }
  // v3 is metadata only. Do not open, select or invoke it.
  const v3 = fields(fields(config.compatibility, ["hooksV3"]).hooksV3, ["status", "commit", "path", "sha256", "contract", "bindingOwner"]);
  requireSelection(v3.status === "reference-only" && typeof v3.commit === "string" && /^[a-f0-9]{40}$/.test(v3.commit) && hex(v3.sha256) &&
    v3.path === "hooks/v3/selection.json" && v3.contract === "docs/contracts/shared-hooks-v3.md" && v3.bindingOwner === "PAP-494");
  const resources = object(config.resources);
  const ids = list(Object.keys(resources), id);
  const known = (value: unknown): value is string => id(value) && own(resources, value);
  const inlineKeys = new Set<string>();
  const parsed = new Map(ids.map(key => {
    const base = object(resources[key]);
    const kind = choice(base.kind, ["instruction", "workflow", "policy"] as const);
    const r = fields(base, ["kind", "path", "sha256", "provider", "required", "intent", "phase"],
      ["hosts", "launchTypes", "dependsOn", "overrides", ...(kind === "instruction" ? ["section", "paragraph", "adaptation"] : kind === "workflow" ? ["sections", "trigger"] : [])]);
    const { path, sha256, provider, required, intent, phase } = r;
    requireSelection(locator(path) && hex(sha256) && id(provider) && typeof required === "boolean");
    const hostList = list(optional(r, "hosts", hosts), oneOf(hosts));
    const launchList = list(optional(r, "launchTypes", launchTypes), oneOf(launchTypes));
    const dependencies = list(optional(r, "dependsOn", []), known);
    requireSelection(hostList.length && launchList.length);
    const overrides = fields(optional(r, "overrides", {}), [], ["add", "disable", "replace"]);
    requireSelection(!required || !own(r, "overrides"));
    const add = list(optional(overrides, "add", []), oneOf(levels)), disable = list(optional(overrides, "disable", []), oneOf(levels));
    const replace = fields(optional(overrides, "replace", {}), [], [...levels]);
    const successors = new Map(Object.entries(replace).map(([level, targets]) => [level, list(targets, known)]));
    if (kind === "policy") requireSelection(required && path === catalog && provider === "pa-hook-release" && intent === "native-owner" && phase === "before-work" &&
      !["hosts", "launchTypes", "dependsOn"].some(key => own(r, key)));
    else requireSelection(path.startsWith("docs/") && path.endsWith(".md"));
    if (kind === "instruction") {
      requireSelection(intent === "inline" && phase === "startup" && heading(r.section) && Number.isSafeInteger(r.paragraph) && Number(r.paragraph) > 0 &&
        (!own(r, "adaptation") || r.adaptation === "task-tracking-v1"));
      const identity = JSON.stringify([path, r.section, r.paragraph]);
      requireSelection(!inlineKeys.has(identity), "conflict");
      inlineKeys.add(identity);
    }
    if (kind === "workflow") {
      const sections = fields(r.sections, [...hosts]);
      requireSelection(intent === "reference" && phase === "on-request" && r.trigger === "explicit-ticket-guidance" && hosts.every(h => sections[h] === ticketHeadings[h]));
    }
    return [key, { key, kind, path, sha256, provider, required, intent, phase, hostList, launchList, dependencies, add, disable, successors, r }] as const;
  }));
  // A workflow has a separate, host-scoped reader. Reserve its locator
  // before any startup paragraph or guide can read the same file.
  const workflowPaths = new Set([...parsed.values()].filter(r => r.kind === "workflow").map(r => r.path));
  for (const r of parsed.values()) if (r.kind === "instruction") requireSelection(!workflowPaths.has(r.path), "conflict");
  const done = new Set<string>(), visiting = new Set<string>();
  function visit(key: string) {
    if (done.has(key)) return;
    requireSelection(!visiting.has(key), "conflict");
    visiting.add(key);
    for (const dep of parsed.get(key)!.dependencies) visit(dep);
    visiting.delete(key);
    done.add(key);
  }
  ids.forEach(visit);
  const defaults = list(fields(config.defaults, ["resources"]).resources, known);
  for (const kind of ["policy", "instruction", "workflow"] as const) {
    const matching = defaults.map(key => parsed.get(key)!).filter(r => r.kind === kind && r.required);
    requireSelection(matching.length === 1 && !own(matching[0]!.r, "hosts") && !own(matching[0]!.r, "launchTypes"));
  }
  requireSelection([...parsed.values()].filter(r => r.kind === "policy").length === 1);
  const scopes = object(config.teams), modes = object(config.modes);
  type Origin = "default" | Level;
  const dispositions: { id: string; reason: string; origin: Origin }[] = [];
  let selected = defaults.map(key => ({ key, origin: "default" as Origin }));
  const disabled = new Set<string>();
  let operatingOrigin: Level | undefined;
  const modeKey = `${team.name}/${mode.id}`;
  const layers = [["team", optional(scopes, team.name, {})], ["mode", optional(modes, modeKey, {})], ["operator", operator === undefined ? {} : operator]] as const;
  for (const [level, raw] of layers) {
    const layer = fields(raw, [], ["add", "disable", "replace", ...(level === "operator" ? [] : ["skillGroups"])]);
    const add = list(optional(layer, "add", []), known), disable = list(optional(layer, "disable", []), known);
    const replace = object(optional(layer, "replace", {}));
    const from = list(Object.keys(replace), known), to = list(Object.values(replace), known);
    const skillGroups = list(optional(layer, "skillGroups", []), oneOf(["operating"]));
    const changed = [...from, ...to, ...add, ...disable];
    requireSelection(new Set(changed).size === changed.length && ![...to, ...add].some(key => disabled.has(key)), "conflict");
    const denied = changed.filter(key => {
      const r = parsed.get(key)!;
      if (r.required) return true;
      if (add.includes(key)) return !r.add.includes(level);
      if (disable.includes(key)) return !r.disable.includes(level);
      if (!own(replace, key)) return false;
      const other = parsed.get(replace[key] as string)!;
      return !r.successors.get(level)?.includes(other.key) || r.kind !== other.kind || r.provider !== other.provider || r.intent !== other.intent || r.phase !== other.phase;
    });
    if (denied.length) {
      for (const key of changed) dispositions.push({ id: key, origin: level, reason: denied.includes(key) ? "override-denied" : "layer-not-applied" });
      continue;
    }
    for (const key of from) {
      const index = selected.findIndex(x => x.key === key), next = replace[key] as string;
      requireSelection(index >= 0 && !selected.some(x => x.key === next), "conflict");
      selected[index] = { key: next, origin: level };
      dispositions.push({ id: key, origin: level, reason: "replaced" });
    }
    for (const key of add) if (!selected.some(x => x.key === key)) selected.push({ key, origin: level });
    for (const key of disable) {
      disabled.add(key);
      selected = selected.filter(x => x.key !== key);
      dispositions.push({ id: key, origin: level, reason: "disabled" });
    }
    if (skillGroups.includes("operating")) operatingOrigin = level;
  }
  const skills = new Map<string, { entry: SkillEntry; origin: Level }>();
  function selectSkill(entry: SkillEntry, origin: Level) {
    const previous = skills.get(entry.name);
    // A more specific declaration can repeat an intent, but there is no
    // replacement authority for a different delivery method.
    requireSelection(!previous || previous.entry["inject-as"] === entry["inject-as"], "conflict");
    skills.set(entry.name, { entry, origin });
  }
  if (operatingOrigin) {
    const names = list(object(parse(read(groupSource))).skills, id);
    for (const name of names) selectSkill({ name, "inject-as": "reference" }, operatingOrigin);
  }
  for (const skill of mode.skills ?? []) {
    requireSelection(id(skill.name) && oneOf(skillIntents)(skill["inject-as"]));
    selectSkill({ ...skill }, "mode");
  }
  for (const [name, { origin }] of skills) {
    try { read.check(`skills/global/${name}/SKILL.md`); }
    catch (error) {
      if (!(error instanceof TrackedSelectionError)) throw error;
      dispositions.push({ id: name, origin, reason: `skill-${error.causeCode}` });
      skills.delete(name);
    }
  }
  const excluded = new Map<string, string>();
  const paragraphs = new Map<string, { source: string; adapted: string }>();
  for (const { key } of selected) {
    const r = parsed.get(key)!;
    if (!r.hostList.includes(host as typeof hosts[number]) || !r.launchList.includes(launch)) { excluded.set(key, "not-applicable"); continue; }
    if (r.kind !== "instruction") continue;
    try {
      const content = section(text(read(r.path, r.sha256)), r.r.section as string).split(/\r?\n\s*\n/)[Number(r.r.paragraph) - 1];
      requireGuidance(r.path, content);
      if (r.r.adaptation) requireSelection(content.split(taskPhrase).length === 2);
      else requireSelection(!content.includes("`todo`"));
      const body = r.r.adaptation ? content.replace(taskPhrase, taskPhrases[host as typeof hosts[number]]) : content;
      paragraphs.set(key, { source: content, adapted: body });
    } catch (error) {
      if (r.required || !(error instanceof TrackedSelectionError)) throw error;
      excluded.set(key, error.causeCode);
    }
  }
  const selectedKeys = new Set(selected.map(({ key }) => key));
  for (const key of done) if (selectedKeys.has(key) && !excluded.has(key)) {
    const resource = parsed.get(key)!;
    const cause = resource.dependencies.find(dep => !selectedKeys.has(dep) || excluded.has(dep) ||
      (resource.kind === "instruction" && parsed.get(dep)!.kind === "workflow"));
    if (cause) excluded.set(key, `dependency:${cause}`);
  }
  const entries = selected.flatMap(({ key, origin }) => {
    const r = parsed.get(key)!;
    const reason = excluded.get(key);
    if (reason) {
      requireSelection(!r.required, "missing");
      dispositions.push({ id: key, origin, reason });
      return [];
    }
    return [{ id: key, origin, kind: r.kind, provider: r.provider, path: r.path, sha256: r.sha256, required: r.required, dependencies: r.dependencies }];
  });
  // Full-document reads cannot preserve a paragraph-level omission. Use
  // the final selection so an authorized later addition still takes effect.
  const retained = new Set(entries.map(entry => entry.id));
  const blockedGuidePaths = new Set(workflowPaths);
  for (const r of parsed.values()) {
    if (r.kind === "instruction" && !retained.has(r.key)) blockedGuidePaths.add(r.path);
  }
  const h = choice(host, hosts);
  return {
    entries, dispositions, blockedGuidePaths, skills: [...skills.values()].map(skill => skill.entry), policyPin: entries.find(e => e.kind === "policy")!.sha256,
    inline: entries.flatMap(r => r.kind === "instruction" ? [{ id: r.id, path: r.path, ...paragraphs.get(r.id)! }] : []),
    bindDependencies(protectedLaunch: boolean) {
      // A workflow is a reference. Its reader checks protection on use.
      // Instructions, however, are delivered before that reader can run.
      const unavailable = new Set<string>();
      const omissions: typeof dispositions = [];
      for (const key of done) {
        if (!retained.has(key)) continue;
        const r = parsed.get(key)!;
        if (r.kind === "policy" && !protectedLaunch) unavailable.add(key);
        if (r.kind !== "instruction") continue;
        const cause = r.dependencies.find(dep => unavailable.has(dep));
        if (!cause) continue;
        requireSelection(!r.required, "owner");
        unavailable.add(key);
        omissions.push({ id: key, origin: entries.find(entry => entry.id === key)!.origin, reason: `dependency:${cause}` });
      }
      return { omissions, unavailable };
    },
    workflow: entries.filter(r => r.kind === "workflow").map(r => ({ ...r, firstUse: "explicit-ticket-guidance" as const, section: ticketHeadings[h] })),
    readWorkflow(path: string, pin: string) {
      const body = text(read(path, pin));
      const headingOffset = body.search(/^## /m);
      requireSelection(headingOffset > 0 && sha(body.slice(0, headingOffset)) === "428c5736816e770ef6f8b64359271564db88fa815dd08bdf68641be51fb304d3");
      for (const runtime of hosts) requireSelection(section(body, ticketHeadings[runtime]) === `\`${ticketCommands[runtime]} ticket show <ID>\``);
      return body.slice(0, headingOffset) + `## ${ticketHeadings[h]}\n\n` + section(body, ticketHeadings[h]);
    },
  };
}
