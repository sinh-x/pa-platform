import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import type { SafetyDecisionCode } from "./safety-policy.js";

// A broken policy dependency must deny an operand, not prevent the runtime
// from registering its hook. Node 22 loads this synchronous ESM leaf on demand.
const requirePolicy = createRequire(import.meta.url);

const shellTools = new Set(["bash", "shell", "execute"]);
const fileTools = new Set(["read", "write", "edit", "multiedit", "notebookedit", "multi_edit", "notebook_edit"]);
const pathKeys = ["path", "filePath", "file_path", "notebook_path"];

type Denial = Exclude<SafetyDecisionCode, "allowed"> | "invalid-call";
const reasons: Record<Denial, string> = {
  "invalid-call": "The tool call did not supply a usable name, input, command, path or working directory.",
  "sensitive-policy-unavailable": "PA could not evaluate its security rules.",
  "protected-path": "The request targets a protected resource.",
  "direct-deletion": "PA does not allow direct deletion.",
  "destructive-command": "PA does not allow this destructive command.",
  "arbitrary-output": "Shell output may go only to the null device or a verified temporary file.",
  "ambiguous-output": "PA could not verify where shell output would go.",
  "path-traversal": "The output path contains a traversal segment.",
  "symlink-escape": "The output path resolves outside the permitted temporary directory.",
};

/** Fixed text only: neither the denial nor its activity record needs input bytes. */
export function trackedToolDenial(code: Denial): string {
  const unavailable = code === "sensitive-policy-unavailable";
  return ["Tool call blocked before execution.", "Condition: This call did not start.", "Source: PA tool safety check.",
    `Reason: ${reasons[code]}`,
    unavailable ? "Correction: Ask the runtime operator to inspect the policy. Impact: none. Actor: agent or operator. Approval: none to ask. Prerequisite: retain the denial."
      : "Correction: Review the request for a permitted alternative. Impact: read-only. Actor: agent or operator. Approval: none for review. Prerequisite: the original request.",
    unavailable ? "Resume Action: After the policy is available, submit the call for a new check." : "Resume Action: Submit a corrected call; PA checks it again.",
  ].join("\n");
}

/** Inspect declared operands only, never tool prose or managed session state. */
export function checkTrackedToolCall(tool: unknown, input: unknown, cwd: string = process.cwd()): string | undefined {
  if (typeof tool !== "string" || !tool.trim() || !input || typeof input !== "object" || Array.isArray(input) || !isAbsolute(cwd)) return trackedToolDenial("invalid-call");
  const name = tool.toLowerCase().replace(/^functions\./, "");
  const fields = input as Record<string, unknown>;
  const check = (kind: "shell" | "path", value: unknown) => {
    if (typeof value !== "string" || !value.trim() || value.includes("\0")) return trackedToolDenial("invalid-call");
    try {
      const { evaluateSafetyPolicy } = requirePolicy("./safety-policy.js") as typeof import("./safety-policy.js");
      const decision = evaluateSafetyPolicy({ kind, value }, { cwd });
      return decision.code === "allowed" ? undefined : trackedToolDenial(decision.code);
    } catch {
      return trackedToolDenial("sensitive-policy-unavailable");
    }
  };
  if (shellTools.has(name)) {
    const denial = check("shell", fields.command);
    if (denial) return denial;
  }
  let paths = 0;
  for (const key of pathKeys) {
    if (!Object.hasOwn(fields, key)) continue;
    const value = fields[key];
    for (const item of Array.isArray(value) ? value : [value]) {
      const denial = check("path", item);
      if (denial) return denial;
      paths++;
    }
  }
  return fileTools.has(name) && !paths ? trackedToolDenial("invalid-call") : undefined;
}
