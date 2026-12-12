#!/usr/bin/env node
import { renderClaudeStatusLine, unavailableStatusLine } from "@pa-platform/pa-core/context-statusline";

process.stdout.write(`${await renderClaudeStatusLine(process.stdin).catch(unavailableStatusLine)}\n`);
