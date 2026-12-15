import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexEvents } from "../events.js";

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
  assert.equal(replay([...start, ...Array(600).fill({ type: "item.completed", item }), end], "", "fixture"), "complete");
  assert.equal(replay(start), "partial");
  assert.equal(replay([]), "partial");
});

test("crossed identities, failed tools and malformed streams cannot succeed", () => {
  assert.equal(replay([...start, end], "", "other"), "failed");
  for (const bad of [start[0], { ...end, thread_id: "other" }, { type: "turn.failed" }, { type: "error" },
    { type: "item.completed", item: { ...item, status: "denied" } }, { type: "item.completed", item: { ...item, exit_code: 1 } }]) {
    assert.equal(replay([...start, bad, end]), "failed");
  }
  for (const tail of ["{", "invalid\n", "x".repeat(1024 * 1024 + 1)]) assert.equal(replay([...start, end], tail), "failed");
});
