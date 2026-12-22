import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPolicyCommand } from "../worktree-return/policy-command.js";
import { changePolicy, readPolicy } from "../worktree-return/policy.js";
import { withPolicyDirectory } from "../worktree-return/storage.js";
import { worktreeReturnStateDir } from "../worktree-return/state.js";
import { runWorktreeReturnCommand } from "../cli/commands/worktree-return.js";

function fixture(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "policy-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const dir = worktreeReturnStateDir(data);
  const terminal = {
    assertAvailable() {}, display(_text: string) {},
    async confirm(prompt: string, expected: string) { return prompt.includes(expected); },
  };
  function legacy(key = "sample") { changePolicy(key, "enable", readPolicy(key, data), data); }
  async function run(action: string, key = "sample", success = true) {
    const out: string[] = [], err: string[] = [];
    const code = await runPolicyCommand([action, "--repo", key], { stdout: s => out.push(s), stderr: s => err.push(s) },
      { data, resolve: k => k === "unknown" ? "other" : k, terminal });
    assert.equal(code, success ? 0 : 1, [...out, ...err].join("\n"));
    assert.equal((success ? err : out).length, 0);
    if (!success) {
      for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"])
        assert.equal(err.filter(line => line.startsWith(label)).length, 1);
      assert.ok(err.join("\n").length <= 2000);
    }
    return (success ? out : err).join("\n");
  }
  return { legacy, run, data, dir, history: join(dir, "policy-history.jsonl"), snapshot: join(dir, "policy.json"), terminal };
}

test("read-only default, fresh typed confirmations and independent audited revisions", async t => {
  const { legacy, run, dir, history, terminal, data } = fixture(t);
  assert.match(await run("show"), /preview, revision 0/);
  assert.equal(existsSync(dir), false);
  const keys: string[] = [];
  terminal.confirm = async (_, key) => { keys.push(key); return true; };
  legacy();
  const first = readFileSync(history, "utf8");
  assert.equal(first.trim().split("\n").length, 1);
  assert.match(await run("pause"), /paused, revision 2/);
  legacy("other");
  assert.match(await run("revoke"), /preview, revision 3/);

  assert.deepEqual(keys, ["sample", "sample"]);
  assert.deepEqual(readPolicy("other", data), { mode: "auto", revision: 1, manifest: [] });
  const rows = readFileSync(history, "utf8");
  assert.ok(rows.startsWith(first));
  await run("show");
  await run("enable", "sample", false);
  assert.equal(readFileSync(history, "utf8"), rows);
});

test("policy show describes the repository's generated-file allowance safely", async t => {
  const {run,dir,snapshot} = fixture(t);
  assert.match(await run("show"), /No generated paths/);
  mkdirSync(dir,{recursive:true});
  const save = (pattern:string) => writeFileSync(snapshot,JSON.stringify({repos:{sample:{manifest:[pattern]}}}));
  save("dist/**");
  assert.ok((await run("show")).includes('["dist/**"]'));
  save("unsafe\u202e/**");
  assert.match(await run("show"), /patterns omitted/);
});

test("invalid keys, absent terminal and mismatched answers never start a write", async t => {
  const { legacy, run, terminal, dir } = fixture(t);
  for (const key of ["unknown", "../path", "secret\n" + "x".repeat(2001)])
    assert.doesNotMatch(await run("enable", key, false), /secret/);
  legacy();
  terminal.confirm = async () => false;
  assert.match(await run("pause", "sample", false), /did not match/);
  terminal.assertAvailable = () => { throw new Error("private"); };
  assert.doesNotMatch(await run("pause", "sample", false), /private/);
  assert.equal(existsSync(dir), true);
});

test("reject interrupted or invalid history and snapshot without replay or overwrite", async t => {
  const { legacy, run, history, snapshot } = fixture(t);
  legacy();
  const old = readFileSync(snapshot);
  await run("pause");
  const good = readFileSync(history);
  for (const malformed of [good.subarray(0, -1), Buffer.from("bad\n"), Buffer.concat([good, good])]) {
    writeFileSync(history, malformed);
    await run("revoke", "sample", false);
    assert.deepEqual(readFileSync(history), malformed);
  }
  writeFileSync(history, good);
  for (const content of [old, "{", '{"repos":{"sample":{"manifest":["../escape"]}}}']) {
    writeFileSync(snapshot, content);
    await run("show", "sample", false);
    await run("enable", "sample", false);
    assert.deepEqual(readFileSync(history), good);
  }
});

test("manifest preserved and concurrent confirmation cannot overwrite a newer revision", async t => {
  const { legacy, dir, snapshot, run, terminal, data, history } = fixture(t);
  mkdirSync(dir);
  writeFileSync(snapshot, '{"repos":{"sample":{"manifest":["dist/**"]}}}');
  legacy();
  terminal.confirm = async () => {
    terminal.confirm = async () => true;
    await run("revoke");
    return true;
  };
  await run("pause", "sample", false);
  assert.deepEqual(readPolicy("sample", data), { revision: 2, mode: "preview", manifest: ["dist/**"] });
  assert.equal(readFileSync(history, "utf8").trim().split("\n").length, 2);
});

test("symlinked policy state is never written", async t => {
  const { data, dir, run, history } = fixture(t);
  mkdirSync(dir);
  symlinkSync(join(data, "outside"), history);
  await run("enable", "sample", false);
  assert.equal(existsSync(join(data, "outside")), false);
});

test("shared CLI exposes policy help and rejects extra flags", async () => {
  const out: string[] = [], err: string[] = [];
  const io = { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) };
  for (const cli of ["cpa", "ppa"]) {
    assert.equal(await runWorktreeReturnCommand(["policy", "--help"], io, cli), 0);
    assert.match(out.join("\n"), /Automatic returns remain disabled/);
    assert.equal(await runWorktreeReturnCommand(["policy", "enable", "--repo", "sample", "--yes"], io, cli), 1);
    assert.match(err.join("\n"), /No policy update was started/);
  }
});

test("a second writer cannot acquire the same policy directory lock", t => {
  const { data } = fixture(t);
  withPolicyDirectory(data, true, () => {
    assert.throws(() => withPolicyDirectory(data, true, () => assert.fail()), /lock unavailable/);
  });
  assert.equal(withPolicyDirectory(data, true, () => true), true);
});

test("refuse a redirected data root before creating any directory", t => {
  const { data } = fixture(t);
  const alias = join(data, "alias");
  symlinkSync(data, alias);
  assert.throws(() => withPolicyDirectory(join(alias, "new"), true, () => assert.fail()), /Unsafe data root/);
  assert.equal(existsSync(join(data, "new")), false);
});
