#!/usr/bin/env node
import { runContextCommand } from "@pa-platform/pa-core/context-command";

process.exitCode = await runContextCommand(["--statusline"], {
  stdout: text => process.stdout.write(`${text}\n`),
  stderr: () => { /* The status line must not interrupt the session. */ },
}, "cpa");
