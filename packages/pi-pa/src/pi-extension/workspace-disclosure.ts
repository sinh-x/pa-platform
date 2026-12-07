import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { containsWorkspacePath, isExactWorkspacePath, SourceContentSecurityError } from "@pa-platform/pa-core";
import { localContentFailure } from "./local-content-security.js";
import type { PiTicketContext } from "../ticket-session.js";
import type { PiToolDefinition, PiToolResult } from "./index.js";

const TOOL = "pa_evidence_workspace";
const MASK = "[private evidence workspace]";
const READ_REF = "pa-private-workspace:";
const WITHHELD = '{"status":"unavailable"}';
const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
const unavailable = () => localContentFailure(new SourceContentSecurityError("LOCAL_SOURCE_UNAVAILABLE", "read-publication"));

interface Delivery {
  session: string;
  id: string;
  path: string;
  current: () => boolean;
}
interface ReadReference { id: string; path: string; delivery: Delivery }
function modelIdentity(model: unknown): string | undefined {
  // Admit only the transport qualified for this boundary. A session's model
  // coordinates (not a provider name alone) must stay unchanged at delivery.
  if (!object(model) || !["openai", "openai-codex"].includes(model.provider) || model.api !== "openai-completions"
    || typeof model.id !== "string" || typeof model.baseUrl !== "string") return;
  try {
    const endpoint = new URL(model.baseUrl);
    if (endpoint.username || endpoint.password || !(endpoint.protocol === "https:" ||
      endpoint.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname))) return;
    return JSON.stringify([model.provider, model.api, model.id, model.baseUrl]);
  } catch { return undefined; }
}

/** In-memory owner in the selected native host. The original path goes only to
 * the final model request, never to Pi's tool result, state or capture events.
 * One path per process, no caller-selected publishers or persisted capabilities. */
export class WorkspaceDisclosureOwner {
  #known?: string;
  #observed?: { session: string; model: string };
  #delivery?: Delivery;
  readonly #reads = new Map<string, ReadReference>();

  constructor(private readonly assertHost: () => void) {}

  canStage(session: string): boolean {
    this.assertHost();
    return this.#observed?.session === session && !!this.#observed.model;
  }

  stage(delivery: Delivery): void {
    if (!this.canStage(delivery.session) || !isExactWorkspacePath(delivery.path) || !delivery.id || delivery.id.length > 256
      || this.#known && this.#known !== delivery.path || !delivery.current()) return;
    this.#known = delivery.path;
    this.#delivery = delivery;
  }

  prepare(session: string, model: unknown, context: unknown, signal?: AbortSignal) {
    const identity = modelIdentity(model);
    // Pin the first supported request. Neither changing model nor switching
    // sessions can transfer a staged path. Once tainted, keep projection until
    // process exit, even when the owner can no longer release a result.
    if (!this.#observed && identity && !signal?.aborted) {
      try { this.assertHost(); this.#observed = { session, model: identity }; } catch { /* no staging */ }
    }
    const path = this.#known;
    if (!path) return undefined;
    let privateContext = context;
    const delivery = this.#delivery;
    this.#delivery = undefined; // one request only; no stale replay or cache warming
    this.#reads.clear();
    let released: Delivery | undefined;
    if (delivery && !signal?.aborted && this.#observed?.session === session && this.#observed.model === identity
      && this.#current(delivery) && object(context) && Array.isArray(context.messages)) {
      const matching = context.messages.filter(message => message?.role === "toolResult" && message.toolName === TOOL && message.toolCallId === delivery.id);
      const content = matching[0]?.content;
      if (matching.length === 1 && Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && content[0].text === WITHHELD) {
        const messages = context.messages.map(message => message === matching[0] ? { ...message,
          content: [{ type: "text", text: JSON.stringify({ status: "available", path }) }],
        } : message);
        privateContext = { ...context, messages };
        released = delivery;
      }
    }
    return { context: privateContext, project: (message: unknown) => this.#project(message, path, signal?.aborted ? undefined : released) };
  }

  #current(delivery: Delivery): boolean {
    try { this.assertHost(); return delivery.current(); } catch { return false; }
  }

  #project(message: unknown, path: string, released?: Delivery): unknown {
    if (!object(message) || !Array.isArray(message.content)) throw new Error("Invalid private model response");
    const mayRead = !!released && this.#current(released);
    const result = this.#redact(message) as Record<string, any>;
    const visibleText = result.content.map((part: any) => part?.type === "text" ? part.text : "").join("");
    const splitPath = visibleText.includes(path);
    // Do not change arguments and then run a different operation. The only
    // permitted path use is an ordinary read, re-expanded at its native guard.
    result.content = result.content.flatMap((block: any, index: number) => {
      if (block?.type === "text" && splitPath) return [{ type: "text", text: MASK }];
      if (block?.type !== "toolCall") return [block];
      const raw = message.content[index];
      if (JSON.stringify(block) === JSON.stringify(raw)) return [block];
      const input = raw?.arguments;
      const candidate = input?.path;
      const rangeKeys = ["offset", "limit"];
      if (!mayRead || raw.name !== "read" || !object(input) || typeof candidate !== "string" || candidate === path
        || !isExactWorkspacePath(candidate) || !containsWorkspacePath(path, candidate)
        || !Object.keys(input).every(key => key === "path" || rangeKeys.includes(key) && Number.isSafeInteger(input[key]) && input[key] > 0)
        || block.name !== "read" || block.id !== raw.id || this.#reads.size >= 16) {
        return [{ type: "text", text: "Private workspace location withheld from an unsupported tool call." }];
      }
      const token = `${READ_REF}${randomUUID()}`;
      this.#reads.set(token, { id: raw.id, path: candidate, delivery: released });
      const range = Object.fromEntries(rangeKeys.flatMap(key => Object.hasOwn(input, key) ? [[key, input[key]]] : []));
      return [{ ...block, arguments: { ...range, path: token } }];
    });
    if (result.stopReason === "toolUse" && !result.content.some((part: any) => part?.type === "toolCall")) result.stopReason = "stop";
    return result;
  }

  wrapRead(read: PiToolDefinition): PiToolDefinition {
    return { ...read, execute: async (id, input, signal, update, context) => {
      if (typeof input.path !== "string" || !input.path.startsWith(READ_REF)) return read.execute(id, input, signal, update, context);
      const token = input.path, record = this.#reads.get(token);
      try {
        if (!record || record.id !== id || (context as PiTicketContext)?.sessionManager?.getSessionId() !== record.delivery.session
          || signal?.aborted || !this.#current(record.delivery)) return unavailable();
        this.#reads.delete(token);
        // The real path still goes through the existing native read, policy,
        // descriptor acquisition and publication. Never emit private progress.
        const output = await read.execute(id, { ...input, path: record.path }, signal, undefined, context);
        if (!this.#current(record.delivery) || signal?.aborted) return unavailable();
        // Keep the original content array for ReadPublicationOwner correlation.
        // Project before tool_result subscribers can observe the read body.
        const checked = this.#redact(output) as PiToolResult;
        output.content.splice(0, output.content.length, ...checked.content);
        output.details = checked.details;
        if (Object.hasOwn(output, "structuredContent")) output.structuredContent = checked.structuredContent;
        return output;
      } catch { return unavailable(); }
    } };
  }

  #redact(value: unknown): unknown {
    const path = this.#known;
    if (!path) throw new Error("No private workspace observation");
    const leaf = basename(path);
    const text = (s: string) => {
      const masked = s.replaceAll(path, MASK);
      return leaf.length >= 12 ? masked.replaceAll(leaf, MASK) : masked;
    };
    let nodes = 0;
    const project = (raw: unknown, depth: number): unknown => {
      if (depth > 64 || ++nodes > 20000) throw new Error("Private response exceeds projection limit");
      if (typeof raw === "string") return text(raw);
      if (Array.isArray(raw)) return raw.map(part => project(part, depth + 1));
      if (object(raw)) return Object.fromEntries(Object.entries(raw).map(([key, part]) => [text(key), project(part, depth + 1)]));
      return raw;
    };
    return project(value, 0);
  }
}
