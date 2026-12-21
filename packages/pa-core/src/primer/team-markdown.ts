import { lexer, type Token } from "marked";
import { TeamCompositionError } from "./team-errors.js";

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
