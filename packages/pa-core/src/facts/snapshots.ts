import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, matchesGlob } from "node:path";
import { findSensitiveMatch, loadSensitivePatterns } from "../sensitive-patterns.js";
import { getAiUsageDir } from "../paths.js";
import { loadYaml, measured, strings, type Config } from "./model.js";

type Size = {
  root: string;
  bytes: number | null;
  files: number;
  folders: number;
  partial: boolean;
  change: number | null;
};
export interface Disk {
  comparisonDate: string | null;
  roots: Size[];
  largestGrowers: { root: string; change: number }[];
}
const entries = (dir: string) =>
  readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
const outputSubdir = "statistics/daily-facts";
export function disk(cfg: Config, previous?: { date: string; data: Disk }) {
  const base = getAiUsageDir(),
    issues: string[] = [],
    roots = new Map<string, string>();
  const output = join(base, outputSubdir);
  for (const e of entries(base)) if (e.isDirectory()) roots.set(e.name, join(base, e.name));
  try {
    for (const e of entries(join(base, "projects")))
      if (e.isDirectory()) roots.set(`projects/${e.name}`, join(base, "projects", e.name));
  } catch {
    issues.push("Projects inventory unavailable");
  }
  for (const [a, p] of cfg.extraRoots) {
    if (roots.has(a)) throw Error();
    roots.set(a, p);
  }
  const sizes: Size[] = [];
  for (const [root, path] of roots) {
    const size: Size = { root, bytes: 0, files: 0, folders: 0, partial: false, change: null };
    const seen = new Set<string>();
    function visit(p: string) {
      if (p === output) return;
      try {
        const s = lstatSync(p);
        if (!s.isDirectory() && s.nlink > 1) {
          const key = `${s.dev}:${s.ino}`;
          if (seen.has(key)) return;
          seen.add(key);
        }
        size.bytes! += s.blocks * 512;
        if (s.isDirectory()) {
          size.folders++;
          for (const e of readdirSync(p)) visit(join(p, e));
        } else size.files++;
      } catch {
        size.partial = true;
        if (p === path && !size.folders) size.bytes = null;
      }
    }
    visit(path);
    if (size.partial) issues.push(`${root}: incomplete size`);
    const old = previous?.data.roots.find((r) => r.root === root);
    if (!size.partial && old && !old.partial && old.bytes !== null && size.bytes !== null)
      size.change = size.bytes - old.bytes;
    sizes.push(size);
  }
  const largestGrowers = sizes
    .filter((r) => r.change !== null && r.change > 0)
    .sort((a, b) => b.change! - a.change! || a.root.localeCompare(b.root))
    .slice(0, 10)
    .map((r) => ({ root: r.root, change: r.change! }));
  return measured(
    "snapshot",
    { comparisonDate: previous?.date ?? null, roots: sizes, largestGrowers },
    issues,
    { excluded: "facts output" },
  );
}

interface Drift {
  root: string;
  documented: boolean;
  undocumented: { folder: string; firstSeen: string }[];
  absent: string[];
  duplicates: { digest: string; locations: string[] }[];
}
export interface Layout {
  roots: Drift[];
}
function fileHash(path: string, expected: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size !== expected) throw Error();
    const bytes = Buffer.alloc(expected);
    let offset = 0;
    while (offset < expected) {
      const n = readSync(fd, bytes, offset, expected - offset, null);
      if (!n) throw Error();
      offset += n;
    }
    return createHash("sha256").update(bytes).digest("hex");
  } finally {
    closeSync(fd);
  }
}
export function layout(date: string, cfg: Config, firstSeen: Map<string, string>) {
  const base = getAiUsageDir(),
    issues = new Set<string>(),
    roots: Drift[] = [];
  const policy = loadSensitivePatterns();
  function publicLocation(path: string) {
    const filename = path.split("/").at(-1)!;
    if (
      /\/home\/|\/persist\/|Documents\/ai-usage|[\u0000-\u001f\u007f]/.test(path) ||
      findSensitiveMatch("filename", filename, policy) ||
      findSensitiveMatch("path", path, policy) ||
      findSensitiveMatch("content", path, policy)
    ) {
      return `${path.startsWith("projects/") ? path.split("/").slice(0, 2).join("/") : path.split("/")[0]}/<redacted-${createHash("sha256").update(path).digest("hex").slice(0, 16)}>`;
    }
    return path;
  }
  const workspaces = new Map([["ai-usage", base]]);
  try {
    for (const e of entries(join(base, "projects")))
      if (e.isDirectory()) workspaces.set(`projects/${e.name}`, join(base, "projects", e.name));
  } catch {
    issues.add("Projects inventory unavailable");
  }
  for (const [root, path] of workspaces) {
    try {
      const spec = loadYaml(join(path, "layout.yaml"));
      const folders = entries(path)
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
      const allowed = strings(spec?.allowed ?? []),
        opaque = strings(spec?.opaque ?? []),
        related = strings(spec?.relatedRoots ?? []);
      const drift: Drift = { root, documented: !!spec, undocumented: [], absent: [], duplicates: [] };
      roots.push(drift);
      if (!spec) issues.add(`${root}: layout not documented`);
      else {
        drift.undocumented = folders
          .filter((f) => !allowed.some((a) => matchesGlob(f, a)))
          .map((folder) => ({ folder, firstSeen: firstSeen.get(`${root}\0${folder}`) ?? date }));
        drift.absent = allowed.filter((a) => !folders.some((f) => matchesGlob(f, a))).sort();
      }
      // Without a root layout we cannot prove which top-level trees are opaque.
      if (root === "ai-usage" && !spec) continue;
      const buckets = new Map<number, { path: string; location: string }[]>();
      function visit(alias: string, dir: string, rel: string) {
        try {
          if (!lstatSync(dir).isDirectory()) throw Error();
          for (const e of entries(dir)) {
            const sub = rel ? `${rel}/${e.name}` : e.name;
            // Projects have their own independent scans. Never re-ingest the output.
            if (alias === "ai-usage" && (sub === "projects" || sub === outputSubdir)) continue;
            if (opaque.some((p) => matchesGlob(sub, p) || matchesGlob(sub + "/", p))) continue;
            const p = join(dir, e.name);
            if (e.isDirectory()) visit(alias, p, sub);
            else if (e.isFile()) {
              const { size } = lstatSync(p);
              if (size > cfg.duplicateMaxBytes) continue;
              let bucket = buckets.get(size);
              if (!bucket) buckets.set(size, (bucket = []));
              bucket.push({ path: p, location: `${alias}/${sub}` });
            }
          }
        } catch {
          issues.add(`${alias}: duplicate scan incomplete`);
        }
      }
      visit(root, path, "");
      for (const alias of new Set(related)) {
        const p = cfg.extraRoots.get(alias);
        if (p) visit(alias, p, "");
        else issues.add(`${root}: unknown related root`);
      }
      for (const [size, files] of buckets)
        if (files.length > 1) {
          const groups = new Map<string, string[]>();
          for (const f of files)
            try {
              const key = fileHash(f.path, size);
              let list = groups.get(key);
              if (!list) groups.set(key, (list = []));
              list.push(f.location);
            } catch {
              issues.add(`${root}: duplicate scan incomplete`);
            }
          for (const [digest, locations] of groups)
            if (locations.length > 1)
              drift.duplicates.push({
                digest: digest.slice(0, 16),
                locations: locations.map(publicLocation).sort(),
              });
        }
      drift.duplicates.sort((a, b) => a.digest.localeCompare(b.digest));
    } catch {
      issues.add(`${root}: layout unavailable`);
    }
  }
  return measured("snapshot", { roots }, [...issues].sort(), { maxFileBytes: cfg.duplicateMaxBytes });
}
