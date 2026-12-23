import { isDeepStrictEqual } from "node:util";
import { getDataDir } from "../paths.js";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { isManifestPattern, MAX_STATE_BYTES } from "./state.js";
import { publishPolicy, readPolicyFile, withPolicyDirectory } from "./storage.js";

const modes = { enable: "auto", pause: "paused", revoke: "preview" } as const;
export type PolicyAction = keyof typeof modes;
interface Policy { mode: typeof modes[PolicyAction]; revision: number; manifest: string[] }
export const validRepoKey = (key: unknown): key is string => typeof key === "string" && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(key);
const initial = (): Policy => ({ mode: "preview", revision: 0, manifest: [] });

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid policy or audit history");
}

export function canTransition(before: Policy, action: PolicyAction): boolean {
  return Object.hasOwn(modes, action) && modes[action] !== before.mode && (action !== "pause" || before.mode === "auto");
}

function transition(before: Policy, action: PolicyAction): Policy {
  requireValid(canTransition(before, action));
  return { ...before, mode: modes[action], revision: before.revision + 1 };
}

function load(dir?: string) {
  const raw = readPolicyFile(dir, "policy.json");
  const history = readPolicyFile(dir, "policy-history.jsonl");
  const repos = new Map<string, Policy>();
  if (raw !== undefined) {
    const doc = parseReviewEvidenceJson(Buffer.from(raw), "policy.json", MAX_STATE_BYTES) as { repos: Record<string, Policy> };
    requireValid(Object.keys(doc).length === 1 && doc.repos && typeof doc.repos === "object" && !Array.isArray(doc.repos));
    for (const [key, entry] of Object.entries(doc.repos)) {
      requireValid(validRepoKey(key) && Array.isArray(entry.manifest) && entry.manifest.length <= 1024 && entry.manifest.every(isManifestPattern));
      // P1 manifest-only entries predate policy revisions.
      const policy = { ...initial(), manifest: entry.manifest };
      if (Object.keys(entry).length === 1) repos.set(key, policy);
      else {
        requireValid(Object.keys(entry).length === 3 && Object.hasOwn(entry, "mode") && Object.hasOwn(entry, "revision"));
        repos.set(key, { ...entry });
      }
    }
  }
  const replay = new Map<string, Policy>();
  if (history !== undefined) {
    requireValid(history.endsWith("\n"));
    for (const line of history.slice(0, -1).split("\n")) {
      const { repoKey, action, at } = JSON.parse(line);
      requireValid(validRepoKey(repoKey) && typeof action === "string" && Object.hasOwn(modes, action)
        && new Date(at).toISOString() === at);
      const next = transition(replay.get(repoKey) ?? initial(), action as PolicyAction);
      requireValid(line === JSON.stringify({ repoKey, action, at, actor: "operator", mode: next.mode, revision: next.revision }));
      replay.set(repoKey, next);
    }
  }
  for (const key of new Set([...repos.keys(), ...replay.keys()])) {
    const actual = repos.get(key), expected = replay.get(key) ?? initial();
    requireValid(actual && actual.mode === expected.mode && actual.revision === expected.revision);
  }
  return { repos, priorBytes: Buffer.byteLength(history ?? "") };
}

export function readPolicy(key: string, data = getDataDir()): Policy {
  requireValid(validRepoKey(key));
  return withPolicyDirectory(data, false, dir => load(dir).repos.get(key) ?? initial());
}

/** Internal writer. Recheck the exact policy shown before confirmation under lock. */
export function changePolicy(key: string, action: PolicyAction, shown: Policy, data: string): Policy {
  requireValid(validRepoKey(key));
  return withPolicyDirectory(data, true, (dir, root) => {
    requireValid(dir && root !== undefined);
    const { repos, priorBytes } = load(dir);
    const current = repos.get(key) ?? initial();
    requireValid(isDeepStrictEqual({ ...current }, shown));
    const next = transition(current, action);
    repos.set(key, next);
    const row = { repoKey: key, action, at: new Date().toISOString(), actor: "operator", mode: next.mode, revision: next.revision };
    publishPolicy(dir, root, priorBytes, JSON.stringify(row) + "\n", JSON.stringify({ repos: Object.fromEntries(repos) }) + "\n");
    return next;
  });
}
