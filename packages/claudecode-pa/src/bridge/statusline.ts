#!/usr/bin/env node
// Include renderer imports in the host's callback budget.
const entered = performance.now();
const { renderClaudeStatusLine, unavailableStatusLine } = await import("@pa-platform/pa-core/context-statusline");
process.stdout.write(`${await renderClaudeStatusLine(process.stdin, { entered }).catch(unavailableStatusLine)}\n`);
export {};
