import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiAdapter } from "../adapter.js";

test("native launch boundary is not crossed by preflight rejection and is crossed before an ambiguous runner", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-launch-boundary-"));
  try {
    const primerPath = join(root, "primer.md"); writeFileSync(primerPath, "Inert boundary fixture.");
    const opts = { primerPath, deployId: "d-359003", mode: "foreground" as const };
    const observed: string[] = [];
    const rejected = new PiAdapter({ cwd: root, env: {}, versionProbe: () => { throw Error("inert rejection"); }, nativeRegistryProbe: () => undefined,
      runCommand: async () => { observed.push("unexpected runner"); return { status: 0, stdout: "", stderr: "" }; } });
    rejected.registerLaunchBoundary(opts.deployId, () => observed.push("unexpected boundary"));
    assert.equal((await rejected.spawn(opts)).exitCode, 1); assert.deepEqual(observed, []);
    const uncertain = new PiAdapter({ cwd: root, env: {}, versionProbe: () => "0.84.4", nativeRegistryProbe: () => undefined,
      runCommand: async () => { observed.push("runner"); throw Error("inert ambiguous spawn"); } });
    uncertain.registerLaunchBoundary(opts.deployId, () => { observed.push("boundary"); });
    assert.equal((await uncertain.spawn(opts)).exitCode, 1); assert.deepEqual(observed, ["boundary", "runner"]);
    const fenced = new PiAdapter({ cwd: root, env: {}, versionProbe: () => "0.84.4", nativeRegistryProbe: () => undefined,
      supervision: { spawnPty: () => { observed.push("unexpected PTY"); throw Error("PTY must not run"); } } });
    fenced.registerLaunchBoundary(opts.deployId, () => { observed.push("failed fence"); throw Error("inert persistence fault"); });
    assert.equal((await fenced.spawn(opts)).exitCode, 1);
    assert.deepEqual(observed, ["boundary", "runner", "failed fence"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
