export const unsafeGitControls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/u;
const PAGE_BYTES = 32 * 1024;
const PAGE_ROWS = 260;

export const decodeGitText = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

type HunkRow = { kind: "hunk" | "note"; text: string }
  | { kind: "add" | "delete" | "context"; old: number | null; new: number | null; text: string };
type Row = HunkRow | { kind: "invalid" | "limited" };
export type PatchPage = { state: "available"; rows: Row[]; next: number | null }
  | { state: "binary" | "invalid" | "limited" | "unsupported" | "metadata" };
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

function hunkState(text: string): "valid" | "invalid" | "limited" {
  if (unsafeGitControls.test(text)) return "invalid";
  if (text.split("\n").some(line => Buffer.byteLength(line) > 4096)) return "limited";
  try {
    for (const _ of hunkRows(text)) { /* validate row syntax and counts before displaying any of this hunk */ }
    return "valid";
  } catch { return "invalid"; }
}

/** Decode and validate the bounded Git patch structure; display text literally. */
export function projectGitPatch(bytes: Buffer, offset: number): PatchPage | null {
  let text: string;
  try { text = decodeGitText(bytes).replace(/\n$/, ""); } catch { return { state: "invalid" }; }
  if (!text) return { state: "unsupported" };
  const [header, ...body] = text.split(/\n(?=@@ )/);
  if (!header || unsafeGitControls.test(header)) return { state: "invalid" };
  if (!body.length) return { state: /^Binary files .* differ$/m.test(header) ? "binary" : "metadata" };
  const hunks = body.map(text => ({ text, kind: hunkState(text) }));
  if (!hunks.some(h => h.kind === "valid")) return { state: hunks.some(h => h.kind === "invalid") ? "invalid" : "limited" };
  let index = 0, size = 0;
  const rows: Row[] = [];
  for (const h of hunks) {
    const source = h.kind === "valid" ? hunkRows(h.text) : [{ kind: h.kind }];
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
