import { readFileSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import yaml from "js-yaml";
import { expandHome, getConfigDir } from "../paths.js";

export const schemaVersion = "pa-daily-facts/v1";
export const timezone = "Asia/Ho_Chi_Minh";
export const dayMs = 86_400_000;
export const dayStart = (date: string) => Date.parse(`${date}T00:00:00+07:00`);
export const dayOf = (ms: number) => new Date(ms + 7 * 3_600_000).toISOString().slice(0, 10);
export const validDay = (s: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(dayStart(s)) && dayOf(dayStart(s)) === s;
export const sectionNames = ["tickets", "deployments", "aiUsage", "questions", "disk", "layout"] as const;
export type Name = (typeof sectionNames)[number];
export type Kind = "history" | "snapshot";
export interface Section<T = unknown> {
  status: "ok" | "partial" | "unavailable" | "not-measured";
  kind: Kind;
  reason?: string;
  coverage: unknown;
  data: T | null;
}
export interface Facts {
  schemaVersion: typeof schemaVersion;
  date: string;
  timezone: string;
  generatedAt: string;
  run: { elapsedMs: Partial<Record<Name, number>>; registryObservedAt?: string };
  sections: Record<Name, Section>;
}
export function measured<T>(kind: Kind, data: T, issues: string[] = [], coverage: unknown = {}): Section<T> {
  return {
    kind,
    status: issues.length ? "partial" : "ok",
    ...(issues.length ? { reason: issues.join("; ") } : {}),
    coverage,
    data,
  };
}
export function absent(
  kind: Kind,
  reason: string,
  status: "unavailable" | "not-measured" = "unavailable",
): Section<never> {
  return { kind, status, reason, coverage: {}, data: null };
}
export const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === "ENOENT";
export const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
export const label = (v: unknown) => (typeof v === "string" && /^[\w.:-]{1,128}$/.test(v) ? v : "unknown");
export function loadYaml(file: string): Record<string, unknown> | undefined {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 262144) throw Error();
    const value = yaml.load(readFileSync(file, "utf8"), { schema: yaml.JSON_SCHEMA });
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
    return object(value);
  } catch (e) {
    if (missing(e)) return undefined;
    throw e;
  }
}
export function strings(v: unknown): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.length <= 256)) throw Error();
  return v;
}
function pairs(v: unknown): [string, string][] {
  if (v !== object(v)) throw Error();
  return Object.entries(object(v)).map(([a, b]) => {
    if (typeof b !== "string") throw Error();
    return [a, b];
  });
}
export function config() {
  const c = loadYaml(join(getConfigDir(), "facts.yaml")) ?? {};
  const staleDays = c.staleDays ?? 7,
    duplicateMaxBytes = c.duplicateMaxBytes ?? 65536;
  if (
    typeof staleDays !== "number" ||
    !Number.isSafeInteger(staleDays) ||
    staleDays < 1 ||
    typeof duplicateMaxBytes !== "number" ||
    !Number.isSafeInteger(duplicateMaxBytes) ||
    duplicateMaxBytes < 0 ||
    duplicateMaxBytes > 65536
  )
    throw Error();
  const extraRoots = new Map(
    pairs(c.extraRoots ?? { "state:andafit-movement": "~/.local/state/andafit-movement" }).map(([a, p]) => {
      if (label(a) !== a || !isAbsolute(expandHome(p))) throw Error();
      return [a, expandHome(p)];
    }),
  );
  const topicRules = pairs(c.topicRules ?? { selector: "dev-stack selector" }).map(([pattern, topic]) => {
    if (!/^[\w .:-]{1,80}$/.test(topic)) throw Error();
    return { match: new RegExp(pattern, "i"), topic };
  });
  const checkpoints = strings(
    c.checkpointPatterns ?? ["approv", "final.*review", "confirm.*approach", "exact.*review"],
  ).map((x) => new RegExp(x, "i"));
  return { staleDays, duplicateMaxBytes, extraRoots, topicRules, checkpoints };
}
export type Config = ReturnType<typeof config>;
