import type { DeployMode, TeamConfig, TrackedRuntimeName } from "../../types.js";
import { isPlaceholderTemplate, isTrackedObjectiveFile } from "../../primer/team-markdown.js";
import { choice, fields, hex, id, immutable, list, locator, object, oneOf, optional, own, parse, requireSelection, sha, text, type SourceReader } from "./source.js";

export const hosts = ["pi", "claudecode", "codex"] as const;
export const launchTypes = ["interactive", "headless"] as const;
export type LaunchType = typeof launchTypes[number];
const triggers = ["entry", "before-task", "before-page", "before-stage", "before-directed-attachment-change", "before-review-preparation", "before-record", "before-organize"] as const;
export type GuideTrigger = typeof triggers[number] | "cycle-opening";
export const opening = new Set<GuideTrigger>(["entry", "before-task", "before-page", "cycle-opening"]);
const doc = (x: unknown): x is string => locator(x) && /^docs\/.+\.(?:md|html)$/.test(x);
const cycleOpening = ["docs/workflow/reviewer/verification.md", "docs/workflow/html-reporting-reading-design.md", "docs/workflow/templates/outcome-report.html"];

export function requireGuidance(path: string, source: string | undefined): asserts source is string {
  requireSelection(source && source.replace(/<!--[\s\S]*?(?:-->|$)|\{\{[^}]+\}\}/g, "").trim(), "missing");
  if (path.endsWith(".md")) requireSelection(!isPlaceholderTemplate(source), "missing");
}

function projection(path: string, sha256: string, firstUse: GuideTrigger, bytes: Buffer) {
  const source = text(bytes);
  requireGuidance(path, source);
  const boundaries: { offset: number; heading: string | null }[] = [{ offset: 0, heading: null }];
  let offset = 0, fence: string | undefined;
  if (path.endsWith(".md")) for (const line of source.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*?)(?:\r?\n)?$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
    } else if (!fence) {
      const match = /^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n)?$/.exec(line);
      if (match && offset) boundaries.push({ offset, heading: match[1]! });
      else if (match) boundaries[0]!.heading = match[1]!;
    }
    offset += Buffer.byteLength(line);
  }
  const ranges = boundaries.map(({ offset, heading }, index) => {
    const end = boundaries[index + 1]?.offset ?? bytes.length;
    return { id: `s${index + 1}`, heading, offset, length: end - offset, sha256: sha(bytes.subarray(offset, end)) };
  });
  return sha(JSON.stringify({ path, sha256, firstUse, ranges }));
}

export function readGuidePlan(read: SourceReader, manifestPin: string, team: TeamConfig, mode: DeployMode, host: TrackedRuntimeName, launch: LaunchType, sourcePins: Readonly<Record<string, string>>) {
  const map = fields(parse(read("launch-guide-pairs.yaml", manifestPin)), ["schemaVersion", "status", "sourceCommit", "sources", "pageTemplates", "openingGroups", "modes"]);
  requireSelection(map.schemaVersion === "pa-launch-guide-pairs/v1" && map.status === "staged" && typeof map.sourceCommit === "string" && /^[a-f0-9]{40}$/.test(map.sourceCommit));
  const sources = object(map.sources), pages = object(map.pageTemplates), modes = object(map.modes), groups = object(map.openingGroups);
  const key = `${team.name}/${mode.id}`;
  requireSelection(own(modes, key), "route");
  const route = fields(modes[key], ["launch", "gate"], ["opening", "holdHosts", "excludeHosts", "page"]);
  const launchClass = choice(route.launch, [...launchTypes, "both"] as const);
  const gateInput = route.gate;
  requireSelection(id(gateInput));
  const gate: string = gateInput;
  const held = list(optional(route, "holdHosts", []), oneOf(hosts));
  const excluded = list(optional(route, "excludeHosts", []), oneOf(hosts));
  requireSelection(!held.some(h => excluded.includes(h)));
  const state = launchClass !== "both" && launchClass !== launch || excluded.includes(host) ? "excluded" : held.includes(host) ? "held-owner" : "paired";
  function capture(blockedGuidePaths: ReadonlySet<string>, checkProjection: (path: string, body: string) => void) {
    requireSelection(!Object.keys(mode.project_guides ?? {}).length, "owner");
    return captureGuides(read, team, mode, sources, pages, groups, route, gate, launchClass, excluded, sourcePins, blockedGuidePaths, checkProjection);
  }
  return { gate, state, capture };
}

function captureGuides(read: SourceReader, team: TeamConfig, mode: DeployMode, sources: Record<string, unknown>, pages: Record<string, unknown>,
    groups: Record<string, unknown>, route: Record<string, unknown>, gate: string, launchClass: string, excluded: readonly TrackedRuntimeName[],
    sourcePins: Readonly<Record<string, string>>, blockedGuidePaths: ReadonlySet<string>, checkProjection: (path: string, body: string) => void) {
  const page = own(route, "page") ? route.page : undefined;
  requireSelection(!own(route, "page") || id(page) && own(pages, page) && doc(pages[page]));
  const group = route.opening;
  requireSelection(!own(route, "opening") || id(group) && own(groups, group));
  const groupPaths = typeof group === "string" ? list(groups[group], doc) : [];
  if (gate.startsWith("cycle-")) requireSelection(launchClass === "headless" && mode.require_ticket === true && excluded.includes("codex") &&
    groupPaths.length === cycleOpening.length && cycleOpening.every((path, n) => groupPaths[n] === path) && pages[String(page)] === cycleOpening.at(-1));
  const guides = [...new Set([...(team.global_docs ?? []), ...(mode.global_docs ?? [])])];
  requireSelection(!guides.includes("docs/workflow/html-reporting.md") || page !== undefined);
  const embedded = new Set([...(team.instruction ? [team.instruction] : []), ...team.agents
    .filter(agent => !mode.agents || mode.agents.includes(agent.name)).flatMap(agent => agent.instruction ? [agent.instruction] : [])]);
  const objective = mode.objective ?? team.objective;
  if (isTrackedObjectiveFile(objective)) embedded.add(objective);
  const paths = [...new Set([...embedded, ...guides, ...groupPaths, ...(typeof page === "string" ? [pages[page] as string] : [])])];
  requireSelection(paths.every(path => !blockedGuidePaths.has(path)), "conflict");
  const references = paths.map(path => {
    requireSelection(doc(path), "missing");
    const info = own(sources, path) ? fields(sources[path], ["sha256", "firstUse"]) :
      path === objective && own(sourcePins, path) ? { sha256: sourcePins[path], firstUse: "entry" } : undefined;
    requireSelection(info, "missing");
    const pin = info.sha256;
    requireSelection(hex(pin));
    const firstUse = choice(info.firstUse, triggers);
    requireSelection(!embedded.has(path) || firstUse === "entry");
    const body = read(path, pin);
    checkProjection(path, text(body));
    return { path, sha256: pin, firstUse: groupPaths.includes(path) ? "cycle-opening" as const : firstUse,
      projectionSha256: projection(path, pin, firstUse, body), sourceFirstUse: firstUse, embedded: embedded.has(path) };
  });
  const index = immutable(references);
  function verified(path: string, trigger?: GuideTrigger): string {
    const ref = index.find(item => item.path === path);
    requireSelection(ref && (trigger === undefined ? ref.embedded : ref.firstUse === trigger), "delivery");
    const body = read(ref.path, ref.sha256);
    requireSelection(projection(ref.path, ref.sha256, ref.sourceFirstUse, body) === ref.projectionSha256, "drift");
    return text(body);
  }
  return { index, readRole: (path: string) => verified(path), readGuide: (path: string, trigger: GuideTrigger) => verified(path, trigger) };
}
