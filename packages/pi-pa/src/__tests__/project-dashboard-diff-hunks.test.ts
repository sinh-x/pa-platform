import assert from "node:assert/strict";
import test from "node:test";
import { projectGitPatch } from "../project-dashboard-diff-hunks.js";
import { DISPLAY_MARKUP } from "./fixtures/dashboard-display.js";

const headers = "diff --git a/example.txt b/example.txt\nindex 0000000..1111111 100644\n--- a/example.txt\n+++ b/example.txt\n";
const candidate = (a: string, b: string) => Buffer.from(headers + `@@ -1,1 +1,1 @@\n-old first\n+${a}\n@@ -21,1 +21,1 @@\n-old last\n+${b}\n`);

test("diff projection renders literal, numbered rows including previously matched text", () => {
  const page = projectGitPatch(candidate("<strong>Literal markup</strong>", DISPLAY_MARKUP), 0);
  assert.ok(page?.state === "available");
  assert.deepEqual(page.rows, [
    { kind: "hunk", text: "@@ -1,1 +1,1 @@" },
    { kind: "delete", old: 1, new: null, text: "old first" },
    { kind: "add", old: null, new: 1, text: "<strong>Literal markup</strong>" },
    { kind: "hunk", text: "@@ -21,1 +21,1 @@" },
    { kind: "delete", old: 21, new: null, text: "old last" },
    { kind: "add", old: null, new: 21, text: DISPLAY_MARKUP },
  ]);
});

test("oversized or invalid rows hide their entire hunk; malformed and invalid UTF-8 bytes do not appear", () => {
  const limited = projectGitPatch(candidate("ordinary text", "word ".repeat(850)), 0);
  assert.ok(limited?.state === "available");
  assert.deepEqual(limited.rows.at(-1), { kind: "limited" });
  const invalid = projectGitPatch(candidate("ordinary text", "invalid\u001bcontrol"), 0);
  assert.ok(invalid?.state === "available");
  assert.deepEqual(invalid.rows.at(-1), { kind: "invalid" });
  assert.doesNotMatch(JSON.stringify(invalid), /invalid.*control/);
  assert.deepEqual(projectGitPatch(Buffer.from([0xff, 10]), 0), { state: "invalid" });
  assert.deepEqual(projectGitPatch(Buffer.from(headers + "@@ -1,3 +1,3 @@\n+Unexpected\n"), 0), { state: "invalid" });
});
