// PAP-433 P1: exact coverage of ignored paths by the generated-path manifest.
// `git status --ignored=matching` can report a whole ignored directory as one
// record. A directory may be authorized as generated data only after every
// descendant has been enumerated (no symlink is followed, names are decoded
// losslessly) and each one matches the manifest. Anything else is unknown.
import { lstatSync, readdirSync, readlinkSync, type BigIntStats, type Dirent } from "node:fs";
import { join } from "node:path";
import { manifestMatches } from "./state.js";

export const MAX_COVERAGE_ENTRIES = 200_000;

/** Why a path is not covered; `path` is repository-relative, without a trailing slash. */
export type CoverageGap =
  | { readonly kind: "unmatched"; readonly path: string }
  | { readonly kind: "unsupported-type"; readonly path: string }
  | { readonly kind: "unsupported-name"; readonly path: string }
  | { readonly kind: "nested-repository"; readonly path: string }
  | { readonly kind: "unreadable"; readonly path: string }
  | { readonly kind: "too-many-entries"; readonly path: string };

const decoder = new TextDecoder("utf-8", { fatal: true });
/** Lossless name decoding: invalid UTF-8 or control characters are not representable. */
function decodeName(raw: Buffer): string | undefined {
  try {
    const name = decoder.decode(raw);
    // TextDecoder consumes an initial BOM. Never use a different name for lstat.
    return !Buffer.from(name).equals(raw) || /[\0-\x1f\x7f]/.test(name) ? undefined : name;
  } catch { return undefined; }
}

export const NIX_CONFIG = ".pre-commit-config.yaml";

// Only the interactive transaction can request this exception. Compare raw
// link bytes without resolving the store path or turning a name into a glob.
function generatedLink(root: string, relative: string): boolean {
  try {
    const target = readlinkSync(join(root, relative), { encoding: "buffer" }).toString("latin1");
    return /^\/nix\/store\/[0-9abcdfghijklmnpqrsvwxyz]{32}-pre-commit-config\.json$/.test(target);
  } catch { return false; }
}

interface CoverageBudget {
  left: number;
  record?: ((value: string) => void) | undefined;
  manualNix?: boolean;
  visit?: (path: string, stat: BigIntStats) => void;
}

/**
 * Checks one ignored record from Git status. `record` is relative to `root`
 * (the checkout directory); `prefix` maps it to a repository-relative path.
 * Returns undefined when the record and, for a directory, every descendant
 * has coverage; otherwise the first gap in sorted byte order.
 */
export function ignoredPathGap(manifest: readonly string[], root: string, prefix: string, record: string, budget: CoverageBudget = { left: MAX_COVERAGE_ENTRIES }): CoverageGap | undefined {
  const directory = record.endsWith("/");
  const relative = record.replace(/\/+$/, "");
  const where = `${prefix}${relative}`;
  if (!relative || relative.split("/").some(part => part === "" || part === "." || part === ".." || /[\0-\x1f\x7f]/.test(part))) return { kind: "unsupported-name", path: where };
  let stat;
  try { stat = budget.visit ? lstatSync(join(root, relative), { bigint: true }) : lstatSync(join(root, relative)); }
  catch { return { kind: "unreadable", path: where }; }
  budget.record?.(JSON.stringify([where, ...[stat.ino, stat.mode, stat.size, stat.ctimeMs].map(Number)]));
  if ("ctimeNs" in stat) budget.visit?.(where, stat);
  if (directory !== stat.isDirectory()) return { kind: "unsupported-type", path: where };
  if (!stat.isDirectory()) {
    if (!stat.isFile() && !stat.isSymbolicLink()) return { kind: "unsupported-type", path: where };
    if (relative.split("/").at(-1)!.toLowerCase() === ".git") return { kind: "nested-repository", path: where };
    if (budget.manualNix && where === NIX_CONFIG && stat.isSymbolicLink() && generatedLink(root, relative)) return undefined;
    return manifestMatches(manifest, where) ? undefined : { kind: "unmatched", path: where };
  }
  if (!manifestMatches(manifest, `${where}/`)) return { kind: "unmatched", path: where };
  return directoryGap(manifest, join(root, relative), where, budget);
}

function directoryGap(manifest: readonly string[], dir: string, where: string, budget: CoverageBudget): CoverageGap | undefined {
  let entries: Dirent<Buffer>[];
  try { entries = readdirSync(dir, { withFileTypes: true, encoding: "buffer" }); }
  catch { return { kind: "unreadable", path: where }; }
  entries.sort((a, b) => Buffer.compare(a.name, b.name));
  for (const entry of entries) {
    if ((budget.left -= 1) < 0) return { kind: "too-many-entries", path: where };
    const name = decodeName(entry.name);
    if (name === undefined) return { kind: "unsupported-name", path: where };
    const path = `${where}/${name}`;
    if (name.toLowerCase() === ".git") return { kind: "nested-repository", path };
    if (budget.record) {
      try {
        const stat = lstatSync(join(dir, name));
        budget.record(JSON.stringify([path, stat.ino, stat.mode, stat.size, stat.ctimeMs]));
      } catch { return { kind: "unreadable", path }; }
    }
    let isDirectory = entry.isDirectory(), isFile = entry.isFile(), isLink = entry.isSymbolicLink();
    if (budget.visit) {
      const stat = lstatSync(join(dir, name), { bigint: true });
      budget.visit(path, stat);
      isDirectory = stat.isDirectory();
      isFile = stat.isFile();
      isLink = stat.isSymbolicLink();
    }
    if (!isDirectory && !isFile && !isLink && !entry.isFIFO() && !entry.isSocket() && !entry.isBlockDevice() && !entry.isCharacterDevice()) {
      // Unknown dirent type: ask lstat, never stat (no symlink is followed).
      try { const stat = lstatSync(join(dir, name)); isDirectory = stat.isDirectory(); isFile = stat.isFile(); isLink = stat.isSymbolicLink(); }
      catch { return { kind: "unreadable", path }; }
    }
    if (isDirectory) {
      if (!manifestMatches(manifest, `${path}/`)) return { kind: "unmatched", path };
      const gap = directoryGap(manifest, join(dir, name), path, budget);
      if (gap) return gap;
      continue;
    }
    if (!isFile && !isLink) return { kind: "unsupported-type", path };
    if (!manifestMatches(manifest, path)) return { kind: "unmatched", path };
  }
  return undefined;
}

/** One actionable reason per gap kind (paths are repository-relative). */
export function coverageGapReason(gap: CoverageGap): string {
  switch (gap.kind) {
    case "unmatched": return `unknown ignored path ${gap.path}`;
    case "unsupported-type": return `ignored path ${gap.path} is not a regular file, symlink or directory`;
    case "unsupported-name": return `ignored path under ${gap.path} has a name that cannot be represented exactly`;
    case "nested-repository": return `ignored path ${gap.path} is a nested Git repository`;
    case "unreadable": return `could not read ignored path ${gap.path}`;
    case "too-many-entries": return `ignored path ${gap.path} has too many entries to verify`;
  }
}
