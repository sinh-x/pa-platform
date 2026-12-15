import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexEvents, bindCodexThread } from "../events.js";

const start = [{ type: "thread.started", thread_id: "fixture" }, { type: "turn.started" }];
const end = { type: "turn.completed" };
const item = { id: "i", type: "command_execution", command: "private" };

function replay(events: unknown[], tail = "", pointer?: string) {
  const dir = mkdtempSync(join(tmpdir(), "pa-events-"));
  try {
    if (pointer) writeFileSync(join(dir, "session-id-codex.txt"), pointer);
    const log: string[] = [];
    const parser = new CodexEvents(dir, name => log.push(name));
    const bytes = Buffer.from(events.map(event => JSON.stringify(event) + "\n").join("") + tail);
    for (let i = 0; i < bytes.length; i += 29) parser.push(bytes.subarray(i, i + 29));
    assert.ok(log.length <= 512);
    assert.doesNotMatch(log.join(" "), /private/);
    return parser.finish();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("bind a single thread and expose bounded event names only", () => {
  assert.equal(replay([...start, ...Array(600).fill({ type: "item.completed", item: { ...item, status: "completed", exit_code: 0 } }), end], "", "fixture"), "complete");
  assert.equal(replay(start), "partial");
  assert.equal(replay([]), "partial");
});

test("a completed turn cannot hide unfinished or contradictory native work", () => {
  const open = { type: "item.started", item: { ...item, status: "in_progress", exit_code: null } };
  const done = { type: "item.completed", item: { ...item, status: "completed", exit_code: 0 } };
  assert.equal(replay([...start, open, done, end]), "complete");
  for (const records of [[open], [{ ...open, type: "item.completed" }], [open, { ...done, item: { ...done.item, id: "other" } }],
    [open, { ...done, item: { id: item.id, type: "agent_message" } }], [{ ...done, item }],
    [{ ...done, item: { id: "x", type: "file_change", status: "in_progress" } }]]) {
    assert.equal(replay([...start, ...records, end]), "failed");
  }
});

test("crossed identities, failed tools and malformed streams cannot succeed", () => {
  assert.equal(replay([...start, end], "", "other"), "failed");
  for (const bad of [start[0], { ...end, thread_id: "other" }, { type: "turn.failed" }, { type: "error" },
    { type: "item.completed", item: { ...item, status: "denied" } }, { type: "item.completed", item: { ...item, exit_code: 1 } }]) {
    assert.equal(replay([...start, bad, end]), "failed");
  }
  for (const tail of ["{", "invalid\n", "x".repeat(1024 * 1024 + 1)]) assert.equal(replay([...start, end], tail), "failed");
});

test("a nonzero command result permits recovery but never erases a denial or turn failure", () => {
  const failed = { ...item, status: "failed", exit_code: 1 };
  const result = { type: "item.completed", item: failed };
  assert.equal(replay([...start, result, end]), "complete");
  assert.equal(replay([...start, result]), "partial");
  assert.equal(replay([...start, result, { type: "turn.failed" }]), "failed");
  assert.equal(replay([...start, { ...result, type: "item.started" }, end]), "failed");
  for (const override of [{ type: "file_change" }, { error: "private" }, { exit_code: null },
    { exit_code: 0 }, { exit_code: "1" }, { exit_code: 1.2 }, { status: "declined" },
    { status: "rejected" }, { status: "denied" }]) {
    assert.equal(replay([...start, result, { ...result, item: { ...failed, ...override } }, end]), "failed");
  }
});

test("reject corrupt UTF-8 inside valid JSON and after completion across chunk boundaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-events-"));
  try {
    for (const [content, tail, expected] of [
      [[0xe2, 0x82, 0xac], [], "complete"],
      [[0xff], [], "failed"],
      [[], [0xe2], "failed"],
    ] as const) {
      const parser = new CodexEvents(dir, () => {});
      const bytes = Buffer.concat([
        Buffer.from(start.map(event => JSON.stringify(event) + "\n").join("") +
          '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"'),
        Buffer.from(content), Buffer.from('"}}\n{"type":"turn.completed"}\n'), Buffer.from(tail),
      ]);
      for (const byte of bytes) parser.push(Buffer.from([byte]));
      assert.equal(parser.finish(), expected);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only the native pre-turn model metadata advisory can precede a successful turn", () => {
  const message = "Model metadata for `private-model` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
  const notice = { type: "item.completed", item: { id: "item_0", type: "error", message } };
  const beforeTurn = (event: unknown) => replay([start[0], event, start[1], end]);
  assert.equal(beforeTurn(notice), "complete");
  assert.equal(replay([start[0], notice]), "partial");
  assert.equal(replay([...start, notice, end]), "failed");
  for (const extra of [{ status: "denied" }, { message: "private error" }, { message: message + " denied" }]) {
    assert.equal(beforeTurn({ ...notice, item: { ...notice.item, ...extra } }), "failed");
  }
});

test("the hook and stream may publish only the same complete pointer", () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-codex-pointer-"));
  try {
    bindCodexThread(dir, "same");
    bindCodexThread(dir, "same");
    assert.throws(() => bindCodexThread(dir, "other"));
    assert.deepEqual(readdirSync(dir), ["session-id-codex.txt"]);
    assert.equal(readFileSync(join(dir, "session-id-codex.txt"), "utf8"), "same\n");
  } finally { rmSync(dir, { recursive: true }); }
});
