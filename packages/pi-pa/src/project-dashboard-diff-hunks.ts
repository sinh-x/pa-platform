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
  | { state: "binary" | "withheld" | "limited" | "unsupported" | "metadata" | "invalid-text" };
type Hunk = { kind: "safe"; text: string } | { kind: "withheld" | "limited" };
type ScreenedHunk = { kind: "safe"; text: string; old: string; next: string } | Exclude<Hunk, { kind: "safe" }>;
const LINE_BYTES = 4096;
const heading = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const noNewline = "\\ No newline at end of file";

function hunkPosition(title: string) {
  const [, a, aCount, b, bCount] = heading.exec(title) ?? [];
  const old = Number(a), next = Number(b), remainingOld = Number(aCount ?? 1), remainingNext = Number(bCount ?? 1);
  if (![old, next, remainingOld, remainingNext].every(value => Number.isSafeInteger(value) && value <= 1_000_000_000)) throw new Error("Invalid hunk");
  return { old, next, remainingOld, remainingNext };
}
type Position = ReturnType<typeof hunkPosition>;
function complete(position: Position | undefined) {
  if (position && (position.remainingOld !== 0 || position.remainingNext !== 0)) throw new Error("Invalid hunk length");
}
function lineRow(line: string, position: Position): HunkRow {
  if (line === noNewline) return { kind: "note", text: line };
  const mark = line[0];
  if (mark !== "+" && mark !== "-" && mark !== " ") throw new Error("Invalid diff row");
  if ((mark !== "+" && --position.remainingOld < 0) || (mark !== "-" && --position.remainingNext < 0)) throw new Error("Invalid hunk length");
  return { kind: mark === "+" ? "add" : mark === "-" ? "delete" : "context", old: mark === "+" ? null : position.old++,
    new: mark === "-" ? null : position.next++, text: line.slice(1) };
}
function* hunkRows(text: string): Generator<HunkRow> {
  const lines = text.split("\n");
  const title = lines.shift()!, position = hunkPosition(title);
  yield { kind: "hunk", text: title };
  for (const line of lines) yield lineRow(line, position);
  complete(position);
}

function screenHunk(text: string, patterns: SensitivePatternSet): ScreenedHunk {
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
    if (text.split("\n").some(line => Buffer.byteLength(line) > LINE_BYTES)) return { kind: "limited" };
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

/** Authorized raw reads stream stdout until one bounded page is ready. No
 * whole-patch buffer or total-byte cutoff. Preserve UTF-8, hunk grammar and
 * per-line/page bounds; a continuation replays the same pinned Git diff. */
export function rawGitPatchPager(offset: number) {
  const buffer = Buffer.alloc(LINE_BYTES + 1); // 4 KiB payload plus Git marker
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const rows: Row[] = [];
  let length = 0, index = 0, size = 0, overlong = false, header = false, binary = false, invalid = false;
  let position: Position | undefined, next: number | null = null;
  function emit(row: Row) {
    const at = index++;
    if (at < offset) return;
    const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (rows.length >= PAGE_ROWS || size + bytes > PAGE_BYTES) { next = at; return; }
    rows.push(row); size += bytes;
  }
  function newline() {
    // Skip overlong source rows without decoding or retaining their tail. Still
    // advance the hunk counters using the Git marker so later lines keep their numbers.
    try {
      const line = overlong ? String.fromCharCode(buffer[0]!) : decoder.decode(buffer.subarray(0, length));
      if (!header) {
        if (overlong || !line.startsWith("diff --git ")) throw new Error("Invalid patch header");
        header = true;
      } else if (line.startsWith("@@ ")) {
        complete(position);
        if (binary) throw new Error("Invalid binary diff");
        position = hunkPosition(line); emit({ kind: "hunk", text: line });
      } else if (position) {
        const row = lineRow(line, position);
        emit(overlong ? { kind: "limited" } : row);
      } else {
        if (overlong || line.startsWith("diff --git ")) throw new Error("Invalid patch header");
        binary ||= /^Binary files .* differ$/.test(line);
      }
    } catch { invalid = true; }
    length = 0; overlong = false;
  }
  return {
    write(chunk: Buffer): boolean {
      for (let start = 0; start < chunk.length;) {
        const end = chunk.indexOf(10, start), pieceEnd = end < 0 ? chunk.length : end;
        const count = Math.min(pieceEnd - start, buffer.length - length);
        chunk.copy(buffer, length, start, start + count); length += count;
        overlong ||= count < pieceEnd - start;
        if (end < 0) break;
        newline();
        if (next !== null || invalid) return false;
        start = end + 1;
      }
      return true;
    },
    finish(): PatchPage | null {
      if (!invalid && next === null && (length || overlong)) newline();
      if (invalid) return { state: "invalid-text" };
      if (next === null) try { complete(position); } catch { return { state: "invalid-text" }; }
      if (!header) return { state: "unsupported" };
      if (!position) return { state: binary ? "binary" : "metadata" };
      return rows.length ? { state: "available", rows, next } : null;
    },
  };
}
