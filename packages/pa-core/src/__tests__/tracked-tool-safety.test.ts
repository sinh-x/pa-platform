import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkTrackedToolCall as check } from "../tracked-tool-safety.js";

test("tracked calls classify shell and declared path operands, not content, patterns or checkout selection", () => {
  for (const name of ["Bash", "functions.bash", "shell", "execute"]) {
    assert.match(check(name, { command: "rm build" })!, /direct deletion/);
    assert.equal(check(name, { command: "git worktree list" }), undefined);
  }
  for (const key of ["path", "filePath", "file_path", "notebook_path"]) {
    assert.match(check("custom", { [key]: ["readme.txt", ".env"] })!, /protected resource/);
  }
  assert.equal(check("Write", { file_path: "notes.md", content: "rm build; cat .env" }), undefined);
  assert.equal(check("Grep", { pattern: ".env" }), undefined);
  assert.equal(check("TaskUpdate", { taskId: "1", status: "pending" }), undefined);
});

test("relative operands use the runtime cwd; invalid local policy blocks without disclosing input", t => {
  const dir = mkdtempSync(join(tmpdir(), "tracked-safety-"));
  const config = process.env.PA_PLATFORM_CONFIG;
  t.after(() => {
    if (config === undefined) delete process.env.PA_PLATFORM_CONFIG; else process.env.PA_PLATFORM_CONFIG = config;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.PA_PLATFORM_CONFIG = dir;
  writeFileSync(join(dir, ".env"), "");
  symlinkSync(".env", join(dir, "alias"));
  assert.match(check("Read", { file_path: "alias" }, dir)!, /protected resource/);
  assert.match(check("Bash", { command: "cat alias" }, dir)!, /protected resource/);
  writeFileSync(join(dir, "sensitive-patterns.yaml"), "filenames: ['[']");
  assert.match(check("Read", { file_path: "notes.md" }, dir)!, /could not evaluate its security rules/);
});

test("unusable operands fail closed with bounded, plain-text guidance", () => {
  for (const [name, input] of [[null, {}], ["Bash", {}], ["Bash", { command: [] }], ["Read", null],
    ["NotebookEdit", {}], ["read", { path: [null] }], ["Write", { path: ".env." + "private".repeat(3000) }]] as const) {
    const reason = check(name, input)!;
    assert.ok(reason.length <= 2000);
    assert.doesNotMatch(reason, /private/);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(reason.split(`\n${label}:`).length, 2);
  }
});
