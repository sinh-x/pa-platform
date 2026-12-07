import assert from "node:assert/strict";
import test from "node:test";
import { loadSensitivePatterns } from "@pa-platform/pa-core";
import { projectGitPatch, rawGitPatchPager } from "../project-dashboard-diff-hunks.js";

const headers = "diff --git a/example.txt b/example.txt\nindex 0000000..1111111 100644\n--- a/example.txt\n+++ b/example.txt\n";
const candidate = (a: string, b: string) => Buffer.from(headers + `@@ -1,1 +1,1 @@\n-old first\n+${a}\n@@ -21,1 +21,1 @@\n-old last\n+${b}\n`);

test("diff projection renders literal, numbered rows and withholds only independently blocked hunks", () => {
  const patterns = loadSensitivePatterns("unused", () => "contents:\n  - 'restricted demo marker'");
  const page = projectGitPatch(candidate("<strong>Literal markup</strong>", "restricted demo marker"), patterns, 0);
  assert.equal(page?.state, "available");
  assert.deepEqual(page?.rows, [
    { kind: "hunk", text: "@@ -1,1 +1,1 @@" },
    { kind: "delete", old: 1, new: null, text: "old first" },
    { kind: "add", old: null, new: 1, text: "<strong>Literal markup</strong>" },
    { kind: "withheld" },
  ]);
  assert.doesNotMatch(JSON.stringify(page), /restricted demo marker|old last/);
});

test("an aggregate sensitive match cannot be bypassed by splitting the match over two clean hunks", () => {
  const patterns = loadSensitivePatterns("unused", () => "contents:\n  - 'alpha demo marker[\\s\\S]+beta demo marker'");
  assert.deepEqual(projectGitPatch(candidate("alpha demo marker", "beta demo marker"), patterns, 0), { state: "withheld" });
});

test("oversized lines hide their entire hunk; malformed or invalid UTF-8 bytes do not appear", () => {
  const patterns = loadSensitivePatterns("unused", () => undefined);
  const result = projectGitPatch(candidate("ordinary text", "word ".repeat(850)), patterns, 0);
  assert.equal(result?.state, "available");
  assert.deepEqual(result?.rows.at(-1), { kind: "limited" });
  assert.equal(projectGitPatch(Buffer.from([0xff, 10]), patterns, 0)?.state, "withheld");
  assert.deepEqual(projectGitPatch(Buffer.from(headers + "@@ -1,3 +1,3 @@\n+Unexpected\n"), patterns, 0), { state: "withheld" });
});

test("raw pages keep screened-looking text literal, bound overlong lines and parse across byte chunks", () => {
  const pager = rawGitPatchPager(0);
  const bytes = Buffer.from(headers + "@@ -0,0 +1,3 @@\n+const cache_key = 'Québec';\n+" + "a".repeat(9000) + "\n+after\n");
  for (let i = 0; i < bytes.length; i += 7) assert.equal(pager.write(bytes.subarray(i, i + 7)), true);
  assert.deepEqual(pager.finish(), { state: "available", next: null, rows: [
    { kind: "hunk", text: "@@ -0,0 +1,3 @@" },
    { kind: "add", old: null, new: 1, text: "const cache_key = 'Québec';" },
    { kind: "limited" }, { kind: "add", old: null, new: 3, text: "after" },
  ] });
  const invalid = rawGitPatchPager(0);
  assert.equal(invalid.write(Buffer.from([0xff, 10])), false);
  assert.deepEqual(invalid.finish(), { state: "invalid-text" });
});
