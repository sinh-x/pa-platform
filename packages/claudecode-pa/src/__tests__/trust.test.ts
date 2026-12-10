import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runClaudeTrust } from "../trust.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cpa-trust-test-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, ".claude.json");
  const paths = ["first", "second", "new", "absent"].map(name => join(root, name));
  paths.slice(0, 3).forEach(folder => mkdirSync(folder));
  const [first, second, fresh] = paths as [string, string, string];
  const input = { untouched: { a: 123 }, projects: { [first]: { hasTrustDialogAccepted: true }, [second]: { hasTrustDialogAccepted: false, keep: "yes" }, elsewhere: { keep: true } } };
  writeFileSync(path, JSON.stringify(input));
  const original = readFileSync(path);
  const lines: string[] = [];
  const options = { path, paths: () => paths, out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  const backups = () => readdirSync(root).filter(file => file.endsWith(".bak")).map(file => join(root, file));
  return { path, first, second, fresh, paths, input, original, lines, options, backups };
}

test("trust check displays each directory state without changing bytes or mtime", async t => {
  const f = fixture(t);
  const before = statSync(f.path).mtimeMs;
  assert.equal(await runClaudeTrust(["--check"], f.options), 1);
  assert.deepEqual(f.lines.map(line => line.slice(0, 12).trim()), ["trusted", "untrusted", "no record", "path missing"]);
  assert.equal(statSync(f.path).mtimeMs, before);
  assert.deepEqual(readFileSync(f.path), f.original);
  assert.deepEqual(f.backups(), []);
});

test("trust apply backs up exact bytes and changes only existing directory trust flags", async t => {
  const f = fixture(t);
  const options = { ...f.options, paths: () => f.paths.slice(0, 3) };
  assert.equal(await runClaudeTrust(["apply", "--yes"], options), 0);
  assert.equal(f.backups().length, 1);
  assert.deepEqual(readFileSync(f.backups()[0]!), f.original);
  assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { ...f.input, projects: {
    ...f.input.projects,
    [f.second]: { hasTrustDialogAccepted: true, keep: "yes" },
    [f.fresh]: { hasTrustDialogAccepted: true },
  } });
  assert.equal(await runClaudeTrust(["--check"], options), 0);
});

test("declined confirmation has no effect; a concurrent change preserves the competing bytes and backup", async t => {
  const f = fixture(t);
  assert.equal(await runClaudeTrust(["apply"], { ...f.options, confirm: async () => false }), 1);
  assert.deepEqual(f.backups(), []);
  assert.deepEqual(readFileSync(f.path), f.original);
  const competing = '{"competing":true}';
  assert.equal(await runClaudeTrust(["apply", "--yes"], { ...f.options, beforeRecheck: () => writeFileSync(f.path, competing) }), 1);
  assert.equal(readFileSync(f.path, "utf8"), competing);
  assert.match(f.lines.join("\n"), /changed concurrently/);
  assert.deepEqual(readFileSync(f.backups()[0]!), f.original);
});
