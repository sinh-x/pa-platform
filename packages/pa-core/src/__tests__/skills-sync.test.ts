import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runSkillsSync } from "../cli/commands/skills-sync.js";

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "pa-sync-"));
  const config = join(root, "config"), claude = join(root, "claude-profile"), pi = join(root, "pi-profile");
  const source = join(config, "skills", "global", "sample-skill"), manifest = join(config, "skills", "default-selection.yaml");
  mkdirSync(source, { recursive: true });
  writeFileSync(manifest, "schemaVersion: pa-default-selection/v1\nskills: [sample-skill]\nclaudePlugins: [some-plugin@marketplace]\n");
  writeFileSync(join(source, "SKILL.md"), "first version");
  const saved = process.env["PA_PLATFORM_HOME"];
  process.env["PA_PLATFORM_HOME"] = config;
  t.after(() => {
    if (saved === undefined) delete process.env["PA_PLATFORM_HOME"]; else process.env["PA_PLATFORM_HOME"] = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const destination = (profile: string) => join(profile, "skills", "sample-skill");
  const invoke = (args: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = runSkillsSync(args, { stdout: s => { out.push(s); }, stderr: s => { err.push(s); } }, { CLAUDE_CONFIG_DIR: claude, PI_CODING_AGENT_DIR: pi });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { root, claude, pi, source, manifest, destination, invoke };
}

test("preview is nonmutating; apply creates shared links and rerun creates nothing", t => {
  const f = fixture(t);
  assert.match(f.invoke([]).out, /Preview: 2 skill link.*Nothing was changed/);
  assert.ok(!existsSync(f.claude) && !existsSync(f.pi));
  const result = f.invoke(["--apply"]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /Created 2 skill link/);
  writeFileSync(join(f.source, "SKILL.md"), "second version");
  for (const profile of [f.claude, f.pi]) {
    const dest = f.destination(profile);
    assert.equal(readlinkSync(dest), f.source);
    assert.equal(readFileSync(join(dest, "SKILL.md"), "utf8"), "second version");
  }
  assert.match(f.invoke(["--apply"]).out, /already linked/);
  assert.deepEqual(f.invoke(["--help"]).err, "");
});

test("a dangling link or local copy prevents both profiles from being changed", t => {
  const f = fixture(t);
  const existing = f.destination(f.pi);
  mkdirSync(join(f.pi, "skills"), { recursive: true });
  symlinkSync(join(f.root, "missing"), existing);
  const result = f.invoke(["--apply"]);
  assert.equal(result.code, 1);
  assert.equal(result.out, "");
  assert.match(result.err, /Pi already has an entry for sample-skill/);
  for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(result.err.split(`${label}:`).length, 2);
  assert.ok(result.err.length <= 2000);
  assert.ok(!existsSync(f.claude));
  assert.ok(lstatSync(existing).isSymbolicLink());
  rmSync(existing);
  mkdirSync(existing);
  writeFileSync(join(existing, "SKILL.md"), "local content");
  assert.equal(f.invoke(["--apply"]).code, 1);
  assert.equal(readFileSync(join(existing, "SKILL.md"), "utf8"), "local content");
  assert.ok(!existsSync(f.claude));
});

test("malformed selections, reserved names and unknown flags cannot create links", t => {
  const f = fixture(t);
  assert.equal(f.invoke(["--force"]).code, 1);
  for (const name of ["../escape", "synced", "sample-skill, sample-skill", '"sample-skill\\n"', "missing-skill"]) {
    writeFileSync(f.manifest, `schemaVersion: pa-default-selection/v1\nskills: [${name}]\n`);
    assert.equal(f.invoke(["--apply"]).code, 1);
    assert.ok(!existsSync(f.claude) && !existsSync(f.pi));
  }
});
