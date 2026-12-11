import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import yaml from "js-yaml";
import { expandHome, getPlatformHomeDir } from "../../paths.js";
import { formatBoundedFiveFieldDiagnostic } from "../../repos.js";

type Profile = "Claude Code" | "Pi";
type Link = { profile: Profile; name: string; source: string; target: string; state: "linked" | "missing" };
type Failure = "source" | "profiles" | "conflict";
class SyncError extends Error {
  constructor(readonly kind: Failure, readonly profile?: Profile, readonly skill?: string) { super(kind); }
}

const HELP = `Usage: pa sync [--apply]\nPreview links from the PA default skills selection to local Claude Code and Pi.\nPass --apply to create the missing links. Existing files and unrelated skills are never replaced or removed.`;
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ioDefault = { stdout: (line: string) => process.stdout.write(`${line}\n`), stderr: (line: string) => process.stderr.write(`${line}\n`) };

function stat(path: string) {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function selectedSkills(configRoot: string): { skills: Array<{ name: string; source: string }>; root: string } {
  try {
    const config = realpathSync(configRoot);
    const skills = join(config, "skills");
    const manifest = join(skills, "default-selection.yaml");
    const root = join(skills, "global");
    const meta = stat(manifest);
    if (!meta?.isFile() || meta.size > 64 * 1024 || realpathSync(root) !== root || !stat(root)?.isDirectory()) throw new Error();
    const doc = yaml.load(readFileSync(manifest, "utf8")) as Record<string, unknown>;
    if (!doc || doc["schemaVersion"] !== "pa-default-selection/v1" || !Array.isArray(doc["skills"]) || doc["skills"].length > 128) throw new Error();
    const entries: Array<{ name: string; source: string }> = [], seen = new Set<string>();
    for (const name of doc["skills"] as unknown[]) {
      if (typeof name !== "string" || name.length > 64 || !skillName.test(name) || name.includes("\n") || name === "synced" || name === "anthropic-skills" || seen.has(name)) throw new Error();
      const source = join(root, name);
      if (!stat(source)?.isDirectory() || !stat(join(source, "SKILL.md"))?.isFile()) throw new Error();
      entries.push({ name, source });
      seen.add(name);
    }
    return { skills: entries, root };
  } catch { throw new SyncError("source"); }
}

/** Resolve existing parent directories and keep any missing suffix for a read-only preview. */
function physicalTarget(path: string): string {
  const entry = stat(path);
  if (entry) {
    if (!entry.isDirectory()) throw new Error();
    return realpathSync(path);
  }
  const parent = dirname(path);
  if (parent === path) throw new Error();
  return resolve(physicalTarget(parent), relative(parent, path));
}

const overlaps = (a: string, b: string): boolean => [relative(a, b), relative(b, a)].some(r => !r || (r !== ".." && !r.startsWith("../") && !isAbsolute(r)));

function plan(options: { configRoot: string; claude: string; pi: string }): Link[] {
  const { skills, root } = selectedSkills(options.configRoot);
  let claude: string, pi: string;
  try {
    if (!isAbsolute(options.claude) || !isAbsolute(options.pi)) throw new Error();
    claude = physicalTarget(resolve(options.claude, "skills"));
    pi = physicalTarget(resolve(options.pi, "skills"));
    if (overlaps(claude, pi) || overlaps(claude, root) || overlaps(pi, root)) throw new Error();
  } catch { throw new SyncError("profiles"); }
  return ([ ["Claude Code", claude], ["Pi", pi] ] as const).flatMap(([profile, dir]) => skills.map(({ name, source }): Link => {
    const target = join(dir, name);
    try {
      const entry = stat(target);
      if (!entry) return { profile, name, target, source, state: "missing" };
      if (entry.isSymbolicLink() && realpathSync(target) === source) return { profile, name, target, source, state: "linked" };
    } catch { /* Treat unreadable or dangling entries as occupied. */ }
    throw new SyncError("conflict", profile, name);
  }));
}

export function runSkillsSync(argv: readonly string[], io = ioDefault, env: NodeJS.ProcessEnv = process.env): number {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0]!)) { io.stdout(HELP); return 0; }
  const apply = argv.length === 1 && argv[0] === "--apply";
  const blocked = (reason: string, correction: string, resumeAction: string, source = "Skill sync preflight.") => {
    io.stderr("Skill sync did not start: no skill links were changed.\n" + formatBoundedFiveFieldDiagnostic({ condition: "The request stopped before creating links.", source, reason, correction, resumeAction }));
    return 1;
  };
  if (argv.length && !apply) return blocked("The command accepts only --apply or --help.",
    "Read pa sync --help. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: none.", "Retry with supported options; the option check runs again.", "Skill sync option check.");

  let links: Link[];
  try {
    const home = env["HOME"] || homedir();
    links = plan({ configRoot: getPlatformHomeDir(), claude: expandHome(env["CLAUDE_CONFIG_DIR"] || join(home, ".claude")),
      pi: expandHome(env["PI_CODING_AGENT_DIR"] || join(home, ".pi", "agent")) });
  } catch (error) {
    if (error instanceof SyncError && error.kind === "conflict") {
      return blocked(`${error.profile} already has an entry for ${error.skill} that is not the expected link. It was kept.`,
        "Inspect the existing skill before deciding whether to keep it or move it aside. Impact: read-only. Actor: operator. New approval: not required to inspect. Prerequisite: access to the profile.",
        "Retry the preview only after the existing entry is moved aside or points to the intended source; the preflight runs again.");
    }
    const profileError = error instanceof SyncError && error.kind === "profiles";
    return blocked(profileError ? "The skill destinations must be separate directories outside the shared skills source." : "The selected PA configuration did not supply a valid skills/default-selection.yaml and its declared skill directories.",
      "Ask the configuration owner to check the selected source and local profile paths. Impact: none. Actor: operator. New approval: not required to ask. Prerequisite: retain the current configuration.",
      "Retry the preview after the owner confirms the source and destinations; the preflight runs again.");
  }
  const missing = links.filter(link => link.state === "missing");
  if (!links.length) { io.stdout("No default skills are selected. No links were needed."); return 0; }
  if (!missing.length) { io.stdout("Selected skills are already linked in Claude Code and Pi. No action is required."); return 0; }
  if (!apply) {
    io.stdout([`Preview: ${missing.length} skill link(s) would be created. Nothing was changed.`,
      ...missing.map(link => `  ${link.profile}: ${link.name}`), "Run pa sync --apply to create the listed links."].join("\n"));
    return 0;
  }

  let created = 0;
  try {
    for (const link of missing) {
      const dir = dirname(link.target);
      mkdirSync(dir, { recursive: true });
      if (!stat(dir)?.isDirectory() || realpathSync(dir) !== dir) throw new Error();
      symlinkSync(link.source, link.target, "dir"); // Atomic create; never replace even on a race.
      created++;
    }
  } catch {
    io.stderr("Skill sync stopped before all links were created.\n" + formatBoundedFiveFieldDiagnostic({
      condition: `${created} of ${missing.length} planned links were created. Profile directories may also have been created.`,
      source: "Local profile write.", reason: "A destination did not accept a new link. Existing entries were not replaced.",
      correction: "Run pa sync without --apply to inspect the remaining links. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: retain the current profile files.",
      resumeAction: "Apply again only after the preview is clear and the destination can be written; the preflight runs again.",
    }));
    return 1;
  }
  io.stdout(`Created ${created} skill link(s) for Claude Code and Pi. Start a new session to load them.`);
  return 0;
}
