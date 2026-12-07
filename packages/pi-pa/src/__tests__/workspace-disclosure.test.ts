import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceDisclosureOwner } from "../pi-extension/workspace-disclosure.js";
import type { PiToolDefinition } from "../pi-extension/index.js";

const model = { provider: "openai", api: "openai-completions", id: "fixture", baseUrl: "http://127.0.0.1:1/v1" };
const path = "/synthetic/owner/INERT_PRIVATE_WORKSPACE";
const projection = { role: "toolResult", toolName: "pa_evidence_workspace", toolCallId: "lookup",
  content: [{ type: "text", text: '{"status":"unavailable"}' }] };
const original = { messages: [projection] };
const response = (...content: unknown[]) => ({ role: "assistant", stopReason: "toolUse", content });
const call = (id: string, name: string, args: object) => ({ type: "toolCall", id, name, arguments: args });
const safe = (value: unknown) => assert.equal(JSON.stringify(value).includes("INERT_PRIVATE_WORKSPACE"), false);

test("one private model request; projected later read uses the same local reader and a single-use reference", async () => {
  const owner = new WorkspaceDisclosureOwner(() => {});
  assert.equal(owner.canStage("session"), false);
  assert.equal(owner.prepare("session", model, original), undefined);
  assert.equal(owner.canStage("session"), true);
  owner.stage({ id: "lookup", session: "session", path, current: () => true });
  const boundary = owner.prepare("session", model, original)!;
  assert.deepEqual((boundary.context as any).messages[0].content, [{ type: "text", text: JSON.stringify({ status: "available", path }) }]);
  safe(original);
  const message = boundary.project(response({ type: "text", text: path }, call("read-id", "read", { path: `${path}/index.md`, offset: 2 }),
    call("other-id", "bash", { command: `inspect ${path}` }), call("escape-id", "read", { path: `${path}/../index.md` }))) as any;
  safe(message);
  assert.equal(message.content.filter((block: any) => block.type === "toolCall").length, 1);
  const reference = message.content.find((block: any) => block.id === "read-id").arguments;
  assert.match(reference.path, /^pa-private-workspace:/);
  let calls = 0;
  const checked = [{ type: "text" as const, text: `Allowed file in ${path}` }];
  const reader = owner.wrapRead({ execute: async (id, args) => {
    calls++; assert.equal(id, "read-id"); assert.deepEqual(args, { path: `${path}/index.md`, offset: 2 });
    return { content: checked, details: { path } };
  } } as PiToolDefinition);
  const context = { sessionManager: { getSessionId: () => "session" } };
  assert.equal((await reader.execute("wrong-id", reference, undefined, undefined, context)).isError, true);
  assert.equal((await reader.execute("read-id", reference, undefined, undefined, {})).isError, true);
  const result = await reader.execute("read-id", reference, undefined, undefined, context);
  assert.equal(result.content, checked, "existing reader publication can still correlate the content array");
  safe(result);
  assert.equal(result.isError, undefined);
  assert.equal((await reader.execute("read-id", reference, undefined, undefined, context)).isError, true);
  assert.equal(calls, 1);
  const later = owner.prepare("session", model, original)!;
  safe(later.context); safe(later.project(response({ type: "text", text: path })));
});

test("wrong or changed routes, stale proofs and uncorrelated results cannot inject a private path", () => {
  let current = true;
  const owner = new WorkspaceDisclosureOwner(() => { if (!current) throw new Error(path); });
  const changed = { ...model, baseUrl: "http://127.0.0.1:2/v1" };
  owner.prepare("session", { ...model, api: "openai-responses" }, original);
  assert.equal(owner.canStage("session"), false);
  owner.prepare("session", model, original);
  const stage = () => owner.stage({ id: "lookup", session: "session", path, current: () => current });
  for (const [session, selected, context, signal] of [["different", model, original], ["session", changed, original],
    ["session", model, { messages: [projection, projection] }], ["session", model, original, AbortSignal.abort()]] as const) {
    stage(); safe(owner.prepare(session, selected, context, signal)!.context);
  }
  stage(); current = false;
  safe(owner.prepare("session", model, original)!.context);
  current = true; stage();
  const pending = owner.prepare("session", model, original)!;
  current = false;
  const projected = pending.project(response(call("forbidden", "read", { path: `${path}/index.md` }))) as any;
  safe(projected); assert.equal(projected.content.some((block: any) => block.type === "toolCall"), false);
});
