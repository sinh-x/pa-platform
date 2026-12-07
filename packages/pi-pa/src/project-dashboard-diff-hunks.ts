import { findSensitiveMatch, maskSecrets, type SensitivePatternSet } from "@pa-platform/pa-core";

const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/u;
const email = /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;
const locator = /\b[a-z][a-z\d+.-]*:\/\/|\bwww\.|(?:^|[\s"'`=(:{[,])(?:[a-z]:[/\\]|~\/|\.\.?\/|\/\/|\/(?![\s*/]))[\w.%$~\\-]/im;
const opaque = /\b[A-Za-z0-9_-]{32,}\b/;
const PAGE_BYTES = 32 * 1024;
const PAGE_ROWS = 260;

export const decodeGitText = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
export function privateGitText(text: string, patterns: SensitivePatternSet, gitHeaders = false) {
  // Git's generated absent-file marker is not a private path. The exemption is
  // header-only; raw header bytes still go through configured content screening.
  const inspected = gitHeaders ? text.replace(/^(?:(?:---|\+\+\+) \/dev\/null$|Binary files \/dev\/null and |Binary files [^\n]* and \/dev\/null differ$)/gm, "") : text;
  return controls.test(text) || email.test(text) || locator.test(inspected)
    || maskSecrets(text) !== text || Boolean(findSensitiveMatch("content", text, patterns));
}

type HunkRow = { kind: "hunk" | "note"; text: string }
  | { kind: "add" | "delete" | "context"; old: number | null; new: number | null; text: string };
type Row = HunkRow | { kind: "withheld" | "limited" };
export type PatchPage = { state: "available"; rows: Row[]; next: number | null }
  | { state: "binary" | "withheld" | "limited" | "unsupported" | "metadata" };
type SafeHunk = { kind: "safe"; text: string; old: string; next: string } | { kind: "withheld" | "limited" };
const heading = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const noNewline = "\\ No newline at end of file";

function* hunkRows(text: string): Generator<HunkRow> {
  const lines = text.split("\n");
  const title = lines.shift()!;
  const [, a, aCount, b, bCount] = heading.exec(title) ?? [];
  let old = Number(a), next = Number(b), remainingOld = Number(aCount ?? 1), remainingNext = Number(bCount ?? 1);
  if (![old, next, remainingOld, remainingNext].every(value => Number.isSafeInteger(value) && value <= 1_000_000_000)) throw new Error("Invalid hunk");
  yield { kind: "hunk", text: title };
  for (const line of lines) {
    if (line === noNewline) { yield { kind: "note", text: line }; continue; }
    const mark = line[0];
    if (mark !== "+" && mark !== "-" && mark !== " ") throw new Error("Invalid diff row");
    if (mark !== "+") --remainingOld;
    if (mark !== "-") --remainingNext;
    yield { kind: mark === "+" ? "add" : mark === "-" ? "delete" : "context", old: mark === "+" ? null : old++,
      new: mark === "-" ? null : next++, text: line.slice(1) };
  }
  if (remainingOld !== 0 || remainingNext !== 0) throw new Error("Invalid hunk length");
}

function screenHunk(text: string, patterns: SensitivePatternSet): SafeHunk {
  try {
    const sides = { old: [] as string[], next: [] as string[] };
    for (const row of hunkRows(text)) {
      if (row.kind === "hunk" && opaque.test(row.text.slice(row.text.indexOf("@@", 2) + 2))) return { kind: "withheld" };
      if (row.kind === "hunk" || row.kind === "note") continue;
      if (row.kind !== "add") sides.old.push(row.text);
      if (row.kind !== "delete") sides.next.push(row.text);
    }
    const old = sides.old.join("\n"), next = sides.next.join("\n");
    if ([text, old, next].some(t => privateGitText(t, patterns)) || [old, next].some(t => opaque.test(t))) return { kind: "withheld" };
    if (text.split("\n").some(line => Buffer.byteLength(line) > 4096)) return { kind: "limited" };
    return { kind: "safe", text, old, next };
  } catch { return { kind: "withheld" }; }
}

/** Decode and screen the complete bounded candidate before releasing any page.
 * Independently screened hunks can be omitted, but aggregate raw and marker-free
 * screening catches patterns spanning hunks. When a match cannot be localized
 * safely, withhold the whole candidate, not an arbitrary preview prefix. */
export function projectGitPatch(bytes: Buffer, patterns: SensitivePatternSet, offset: number): PatchPage | null {
  let text: string;
  try { text = decodeGitText(bytes).replace(/\n$/, ""); } catch { return { state: "withheld" }; }
  if (!text) return { state: "unsupported" };
  const [header, ...body] = text.split(/\n(?=@@ )/);
  if (!header || privateGitText(header, patterns, true)) return { state: "withheld" };
  if (!body.length) return { state: /^Binary files .* differ$/m.test(header) ? "binary" : "metadata" };
  const hunks = body.map(hunk => screenHunk(hunk, patterns));
  const safe = hunks.filter(h => h.kind === "safe");
  if (!safe.length) return { state: hunks.some(h => h.kind === "withheld") ? "withheld" : "limited" };
  if (privateGitText([header, ...safe.map(h => h.text)].join("\n"), patterns, true)
    || [safe.map(h => h.old).join("\n"), safe.map(h => h.next).join("\n")].some(t => privateGitText(t, patterns) || opaque.test(t))) return { state: "withheld" };
  let index = 0, size = 0;
  const rows: Row[] = [];
  for (const h of hunks) {
    const source = h.kind === "safe" ? hunkRows(h.text) : [{ kind: h.kind }];
    for (const row of source) {
      const at = index++;
      if (at < offset) continue;
      size += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (rows.length >= PAGE_ROWS || size > PAGE_BYTES) return { state: "available", rows, next: at };
      rows.push(row);
    }
  }
  return rows.length ? { state: "available", rows, next: null } : null;
}
