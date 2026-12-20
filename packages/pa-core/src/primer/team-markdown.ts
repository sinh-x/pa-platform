import { lexer } from "marked";

// Only commands in executable position are adapted. Substitution values are
// literal and never pass through another expansion or a guide filter.
export function teamSection(body: string, vars: Record<string, string>, adapter: string, commands: string): string {
  const invocation = new RegExp("^([ \\t]*)pa(?=[ \\t]+(?:" + commands + ")(?=[ \\t\\r\\n]|$))", "gm");
  const text = body.replace(invocation, (_, indent) => indent + adapter)
    .replace(/<runtime-adapter>|\{\{(RUNTIME_ADAPTER|DEPLOY_ID|TEAM_NAME|TODAY|TICKET_ID)\}\}/g,
      (token, key) => !key || key === "RUNTIME_ADAPTER" ? adapter : vars[key] || token);
  if (!text.trim()) throw new Error("Empty team instruction");

  // Marked normalizes line endings and can omit duplicate link definitions.
  // Edit only heading spans, copying every other byte from the source.
  const normalized = text.replace(/\r\n?/g, "\n");
  const blocks = lexer(normalized);
  const endings = text.match(/\r\n?|\n/g) ?? [];
  let cursor = 0, line = 0, nested = "";
  const restore = (value: string) => value.replace(/\n/g, () => endings[line++] ?? "\n");
  for (const block of blocks) {
    const start = normalized.indexOf(block.raw, cursor);
    if (start < 0) {
      if (block.type === "heading") throw new Error("Cannot locate team heading");
      continue;
    }
    nested += restore(normalized.slice(cursor, start));
    cursor = start + block.raw.length;
    let raw = restore(block.raw);
    if (block.type === "heading") {
      const hashes = "#".repeat(Math.min(6, block.depth + 3));
      if (/^ {0,3}#{1,6}(?:\s|$)/.test(raw)) raw = raw.replace(/^( {0,3})#+/, "$1" + hashes);
      else {
        // Keep the title and its final line ending when removing the underline.
        raw = raw.replace(/(?:\r\n?|\n) {0,3}(?:=+|-+)[ \t]*(?=[\r\n]|$)/, "").replace(/^( {0,3})/, "$1" + hashes + " ");
      }
    }
    nested += raw;
  }
  nested += restore(normalized.slice(cursor));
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

export function checkTeamBoundary(primer: string, section: string): void {
  if (!section) return;
  primer = primer.replace(/\r\n?/g, "\n");
  section = section.replace(/\r\n?/g, "\n");
  const start = primer.lastIndexOf(section);
  let offset = 0, inside = false, team = false;
  for (const block of lexer(primer)) {
    const position = primer.indexOf(block.raw, offset);
    if (position < 0) continue;
    offset = position;
    if (block.type === "heading" && block.depth <= 2) team = block.depth === 2 && block.text === "Team";
    if (team && offset === start && block.type === "heading" && block.depth === 3) inside = true;
    if (inside && block.type === "heading" && block.depth <= 2) {
      if (offset >= start + section.length && block.depth === 2 && block.text === "Agents") return;
      break;
    }
    offset += block.raw.length;
  }
  throw new Error("Team instruction crossed a primer section boundary");
}
