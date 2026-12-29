import { lexer, type Token } from "marked";
import { TeamCompositionError } from "./team-errors.js";

/** A tracked objective can be prose that merely ends with a document name. */
export function isTrackedObjectiveFile(value: string): boolean {
  return value.endsWith(".md") && !/\s/.test(value);
}

const PLACEHOLDER_TOKEN_RE = /<[A-Za-z][A-Za-z0-9 _./-]*>/g;
// MIN-B: also match headings with an EMBEDDED placeholder token (e.g.
// `### C1: <Convention Title>`), not just headings that start with one. This
// narrows the future risk window where a template heading slips past detection
// because the placeholder is not the first token. Headings only — generic
// `<T>` inside prose/code is handled separately by PLACEHOLDER_TOKEN_RE.
// MIN-C3-3 (accepted limitation): PLACEHOLDER_TOKEN_RE also matches legit
// generic/HTML angle tokens (`Array<string>`, `<div>`), so a heading-less prose
// doc with >=3 such tokens is skipped as a placeholder. Narrowing to exclude
// code-fence content would break the existing test where all placeholder tokens
// are inside a ``` fence. The `pa: keep-content` opt-out is the documented escape
// hatch for docs that are falsely classified as placeholder templates.
const PLACEHOLDER_HEADING_RE = /^#{1,6}\s+.*<[A-Za-z][A-Za-z0-9 _./-]*>/m;
// Self-ID requires an explicit `# Template:` front-matter marker (colon required).
// A bare `# Template Engine Conventions` prose title (space, no colon) must NOT
// self-identify as a placeholder, so a legit doc with such a title and ≥3 generics
// is still injected (MAJ-1 fix). The `> **Template:**` blockquote form is retained.
const TEMPLATE_SELF_ID_RE = /(?:^#\s*Template:|^>\s+\*\*Template:\*\*)/m;
const PLACEHOLDER_OPT_OUT_RE = /<!--\s*pa:\s*skip-placeholder-template\s*-->/;
const PLACEHOLDER_FORCE_INCLUDE_RE = /<!--\s*pa:\s*keep-content\s*-->/;

export function isPlaceholderTemplate(body: string): boolean {
  if (PLACEHOLDER_FORCE_INCLUDE_RE.test(body)) return false;
  if (PLACEHOLDER_OPT_OUT_RE.test(body)) return true;
  const tokens = body.match(PLACEHOLDER_TOKEN_RE);
  if (!tokens || tokens.length < 3) return false;
  if (TEMPLATE_SELF_ID_RE.test(body)) return true;
  const headingLines = body.split("\n").filter((line) => /^#{1,6}\s+/.test(line));
  if (headingLines.length === 0) return true;
  const filledHeadings = headingLines.filter((line) => !PLACEHOLDER_HEADING_RE.test(line));
  return filledHeadings.length === 0;
}

// Only commands in executable position are adapted. Substitution values are
// literal and never pass through another expansion or a guide filter.
export function teamSection(body: string, vars: Record<string, string>, adapter: string, commands: string): string {
  const invocation = new RegExp("^([ \\t]*)pa(?=[ \\t]+(?:" + commands + ")(?=[ \\t\\r\\n]|$))", "gm");
  const text = body.replace(invocation, (_, indent) => indent + adapter)
    .replace(/<runtime-adapter>|\{\{(RUNTIME_ADAPTER|DEPLOY_ID|TEAM_NAME|TODAY|TICKET_ID)\}\}/g,
      (token, key) => !key || key === "RUNTIME_ADAPTER" ? adapter : vars[key] || token);
  if (!text.trim()) throw new TeamCompositionError("blank");
  const blocks = lexer(text);
  const nested = nestTeamHeadings(text, 3, blocks);
  const last = blocks.at(-1);
  let closure = "";
  if (last?.type === "code") {
    const fence = last.raw.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence && !new RegExp("\\n {0,3}" + fence[0] + "{" + fence.length + ",}[ \\t]*\\n*$").test(last.raw))
      closure = "\n" + fence;
  } else if (last?.type === "html" && /^ {0,3}<!--/.test(last.raw) && !last.raw.includes("-->")) {
    closure = "\n-->";
  }
  return "### Team instruction\n" + nested + closure + "\n";
}

export function checkTeamBoundary(primer: string, section: string, sectionOffset: number): Token[] | undefined {
  if (!section) return;
  // The task or a later role may quote the entire section. Only the slot
  // emitted by the composer counts. Marked uses normalized line endings.
  if (!primer.startsWith(section, sectionOffset)) throw new TeamCompositionError("boundary");
  const start = primer.slice(0, sectionOffset).replace(/\r\n?/g, "\n").length;
  primer = primer.replace(/\r\n?/g, "\n");
  section = section.replace(/\r\n?/g, "\n");
  let offset = 0, inside = false, team = false;
  const blocks = lexer(primer);
  for (const block of blocks) {
    const position = primer.indexOf(block.raw, offset);
    if (position < 0) continue;
    offset = position;
    if (block.type === "heading" && block.depth <= 2) team = block.depth === 2 && block.text === "Team";
    if (team && offset === start && block.type === "heading" && block.depth === 3) inside = true;
    if (inside && block.type === "heading" && block.depth <= 2) {
      if (offset >= start + section.length && block.depth === 2 && block.text === "Agents") return blocks;
      break;
    }
    offset += block.raw.length;
  }
  throw new TeamCompositionError(inside ? "boundary" : "hidden");
}

// Marked strips container prefixes and normalizes line endings. Map the block
// tokens back by line so list markers, quotes, code and duplicate definitions
// survive unchanged. A Setext title can span several lines but ATX cannot.
export function nestTeamHeadings(text: string, depth: number, blocks: Token[] = lexer(text)): string {
  const lines = text.split(/\r\n?|\n/);
  const endings = text.match(/\r\n?|\n/g) ?? [];
  function visit(source: string, tokens: Token[], row: number) {
    let cursor = 0;
    for (const token of tokens) {
      const start = source.indexOf(token.raw, cursor);
      if (start < 0) {
        if (token.type === "heading") throw new TeamCompositionError("heading");
        continue;
      }
      row += source.slice(cursor, start).split("\n").length - 1;
      if (token.type === "list") visit(token.raw, token.items, row);
      else if (token.type === "list_item" || token.type === "blockquote") visit(token.text, token.tokens ?? [], row);
      else if (token.type === "heading") {
        const hashes = "#".repeat(Math.min(6, token.depth + depth));
        const parts = token.raw.trimEnd().split("\n");
        const first = parts[0]!;
        const line = lines[row]!;
        if (!line.trimEnd().endsWith(first.trimEnd())) throw new TeamCompositionError("heading");
        const prefix = line.slice(0, line.trimEnd().length - first.trimEnd().length);
        if (/^ {0,3}#{1,6}(?:\s|$)/.test(first)) {
          lines[row] = prefix + line.slice(prefix.length).replace(/^( {0,3})#+/, "$1" + hashes);
        } else {
          const title = parts.slice(0, -1).map(part => part.trim()).join(" ");
          lines[row] = prefix + first.match(/^ */)![0] + hashes + " " + title;
          for (let i = 1; i < parts.length; i++) {
            lines[row + i] = "";
            endings[row + i - 1] = "";
          }
        }
      }
      cursor = start + token.raw.length;
      row += token.raw.split("\n").length - 1;
    }
  }
  visit(text.replace(/\r\n?/g, "\n"), blocks, 0);
  return lines.map((line, i) => line + (endings[i] ?? "")).join("");
}
