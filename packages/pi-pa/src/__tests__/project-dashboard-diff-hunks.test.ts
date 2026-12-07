import assert from "node:assert/strict";
import test from "node:test";
import { projectGitPatch } from "../project-dashboard-diff-hunks.js";

const headers = "diff --git a/example.txt b/example.txt\nindex 0000000..1111111 100644\n--- a/example.txt\n+++ b/example.txt\n";
const candidate = (a: string, b: string) => Buffer.from(headers + `@@ -1,1 +1,1 @@\n-old first\n+${a}\n@@ -21,1 +21,1 @@\n-old last\n+${b}\n`);

test("diff projection renders literal, numbered rows without filtering paths, URLs, or opaque strings", () => {
  const marker = "https://example.invalid /home/fixture/demo " + "a".repeat(40);
  const page = projectGitPatch(candidate("<strong>Literal markup</strong>", marker), 0);
  assert.equal(page?.state, "available");
  assert.deepEqual(page?.rows, [
    { kind: "hunk", text: "@@ -1,1 +1,1 @@" },
    { kind: "delete", old: 1, new: null, text: "old first" },
    { kind: "add", old: null, new: 1, text: "<strong>Literal markup</strong>" },
    { kind: "hunk", text: "@@ -21,1 +21,1 @@" },
    { kind: "delete", old: 21, new: null, text: "old last" },
    { kind: "add", old: null, new: 21, text: marker },
  ]);
});

test("invalid hunks and oversized lines remain distinct from literal text", () => {
  const oversized = projectGitPatch(candidate("ordinary text", "word ".repeat(850)), 0);
  assert.equal(oversized?.state, "available");
  assert.deepEqual(oversized?.rows.at(-1), { kind: "limited" });
  const controls = projectGitPatch(candidate("ordinary text", "unexpected \u202E control"), 0);
  assert.equal(controls?.state, "available");
  assert.deepEqual(controls?.rows.at(-1), { kind: "invalid" });
  assert.equal(projectGitPatch(Buffer.from([0xff, 10]), 0)?.state, "invalid");
  assert.deepEqual(projectGitPatch(Buffer.from(headers + "@@ -1,3 +1,3 @@\n+Unexpected\n"), 0), { state: "invalid" });
});
