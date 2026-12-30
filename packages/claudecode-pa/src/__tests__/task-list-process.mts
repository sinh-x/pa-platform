// A PA process of its own for tests that kill or pause it (PAP-470).
import { fixtureOwner } from "../../../pa-core/src/__tests__/tracked-hooks-owner.js";
import { runTrackedClaude } from "../run.js";
import { built } from "./task-list-fixture.mjs";

const [root, cwd, binary] = process.argv.slice(2) as [string, string, string];
process.exitCode = await runTrackedClaude([], { cwd, binary, hookScriptPath: built("bridge/hook.js"), releaseOwner: fixtureOwner(root),
  io: { stdout() {}, stderr: line => { process.stderr.write(line + "\n"); } } });
