import { Type } from "typebox";
import { PRIVATE_RELEASE_JSON_MAX_BYTES, PRIVATE_RELEASE_KINDS, PRIVATE_RELEASE_TASK, PrivateReleaseError, privateReleaseJson, type PrivateReleaseCause, type PrivateReleaseRequest } from "@pa-platform/pa-core";
import { authenticatePiPrivateReleaseCaller, privateReleaseDeployment, type PiTicketContext } from "../ticket-session.js";
import type { PiExtensionModule, PiToolResult } from "./index.js";

const NAME = "pa_private_release_json";
const Parameters = Type.Object({
  action: Type.Union([Type.Literal("create"), Type.Literal("verify")]),
  task: Type.String({ maxLength: 64, pattern: PRIVATE_RELEASE_TASK.source }),
  kind: Type.Union(PRIVATE_RELEASE_KINDS.map(kind => Type.Literal(kind))),
  content: Type.Optional(Type.String({ maxLength: PRIVATE_RELEASE_JSON_MAX_BYTES })),
  sha256: Type.Optional(Type.String({ minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" })),
}, { additionalProperties: false });

type Cause = PrivateReleaseCause | "denied";
const guidance: Record<Cause, { source: string; reason: string; correction: string; resume: string }> = {
  denied: { source: "Pi deployment and session identity", reason: "The owning foreground Rogue-One session was not authenticated or is no longer available.",
    correction: "Check the deployment and session identity. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: access to the original deployment.", resume: "Continue only from the active authenticated session. Admission is checked again." },
  input: { source: "Private release JSON contract", reason: "The request or JSON does not match the required fields, format or size limit.",
    correction: "Review the tool's input format and the project JSON schema. Impact: read-only. Actor: agent or operator. New approval: not required. Prerequisite: the intended request and project format.", resume: "Correct the request before submitting it again. Admission is checked again." },
  sensitive: { source: "Sensitive-content policy", reason: "The content was not admitted by sensitive-content or secret-reference checks.",
    correction: "Review the candidate for plaintext credentials and unsupported references without displaying their values. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: access to the original candidate and secret-reference requirements.", resume: "Submit only sanitized JSON with approved references once the check can run. Admission is checked again." },
  directory: { source: "Deployment artifact directory checks", reason: "The writer could not establish the required physical path, ownership, permissions or availability.",
    correction: "Inspect the original deployment artifact directory and its task directory. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: access to the original deployment.", resume: "Continue only once the owning directory is verified. Any action runs admission checks again; do not use another writer or location." },
  conflict: { source: "Exclusive file creation", reason: "An entry already occupies the selected filename; it was not overwritten.",
    correction: "Verify the original file against the intended digest. Impact: read-only. Actor: agent or operator. New approval: not required. Prerequisite: the current deployment and the expected digest.", resume: "Reuse only an exact verified match. Ask the owner to resolve any conflict; do not overwrite or silently rename." },
  readback: { source: "Private release JSON readback", reason: "The file's identity, permissions, bytes or digest could not be verified.",
    correction: "Inspect the original artifact and compare it with the expected digest. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: access to the original artifact and intended bytes.", resume: "Do not pass the artifact to preparation until the same file verifies. Verification runs admission checks again." },
  uncertain: { source: "Private release JSON write and readback", reason: "A file may exist but a complete, byte-exact save was not established.",
    correction: "Inspect the original artifact and compare it with the expected digest. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: access to the original artifact and intended bytes.", resume: "Do not repeat creation or use another writer. Continue only after the original outcome is reconciled." },
};
function failure(code: Cause, action: "create" | "verify"): PiToolResult {
  const { source, reason, correction, resume } = guidance[code];
  const uncertain = code === "uncertain";
  const outcome = action === "create" ? uncertain ? "Private release JSON creation is unverified." : "Private release JSON was not created."
    : "Private release JSON could not be verified.";
  const condition = action === "verify" ? "Readback did not establish the intended artifact; no write was requested."
    : uncertain ? "Creation may have started. Preserve the original destination."
    : code === "directory" ? "File creation did not complete; newly created empty directories may remain."
    : "No new release file was written by this request.";
  return { isError: true, details: { code }, content: [{ type: "text",
    text: `${outcome}\nCondition: ${condition}\nSource: ${source}\nReason: ${reason}\nCorrection: ${correction}\nResume Action: ${resume}` }] };
}

function request(input: Record<string, unknown>): PrivateReleaseRequest | undefined {
  const { action, task, kind, content, sha256 } = input;
  if (Object.keys(input).length !== 4 || typeof task !== "string" || typeof kind !== "string" || !PRIVATE_RELEASE_KINDS.some(k => k === kind)) return;
  const selected = kind as PrivateReleaseRequest["kind"];
  if (action === "create" && typeof content === "string" && !Object.hasOwn(input, "sha256")) return { action, task, kind: selected, content };
  if (action === "verify" && typeof sha256 === "string" && !Object.hasOwn(input, "content")) return { action, task, kind: selected, sha256 };
}

export const registerPrivateReleaseModule: PiExtensionModule = (pi, lifecycle) => {
  const deploymentId = privateReleaseDeployment();
  if (!deploymentId || !pi.on || !pi.registerTool) return;
  const lifetime = new AbortController();
  if (lifecycle) lifecycle.addShutdownStep(() => lifetime.abort());
  else pi.on("session_shutdown", () => lifetime.abort());
  let sessionSha256: string | undefined;
  pi.on("session_start", (_event, context) => {
    if (sessionSha256 || lifetime.signal.aborted) return;
    try {
      const session = authenticatePiPrivateReleaseCaller(context as PiTicketContext);
      if (session.deploymentId === deploymentId) sessionSha256 = session.sessionSha256;
    } catch { /* No session binding, no artifact access. */ }
  });
  pi.registerTool({
    name: NAME, label: "PA Private Release JSON", executionMode: "sequential", parameters: Parameters,
    description: "Create or verify a private release JSON file in this authenticated Pi/Rogue-One deployment. Choose a release-prep-<slug> task and kind config-draft, release-config or task-definition. Create takes exact UTF-8 content (at most 65536 bytes); verify takes the expected SHA-256 and returns metadata only. Use sanitized JSON and AWS secret reference ARNs, never credentials or secret values. No paths, overwrite, command execution, publication or release authority.",
    execute: async (_id, input, signal, _update, context) => {
      const action = input.action === "verify" ? "verify" : "create";
      if (!sessionSha256 || signal?.aborted || lifetime.signal.aborted) return failure("denied", action);
      const body = request(input);
      if (!body) return failure("input", action);
      let directory: string;
      try {
        const session = authenticatePiPrivateReleaseCaller(context as PiTicketContext);
        if (session.deploymentId !== deploymentId || session.sessionSha256 !== sessionSha256) return failure("denied", action);
        directory = session.directory;
      } catch { return failure("denied", action); }
      try {
        // Synchronous bounded I/O, exclusive new-file creation, no caller path
        // or read/modify/write window. Shutdown cannot interleave with this call.
        const receipt = privateReleaseJson(directory, body);
        const text = action === "create" ? `Private release JSON saved and verified at ${receipt.path}. Use this exact file for local preparation.`
          : `Private release JSON matches the expected digest at ${receipt.path}.`;
        return { content: [{ type: "text", text }], details: { ...receipt } };
      } catch (error) {
        return failure(error instanceof PrivateReleaseError ? error.code : action === "create" ? "uncertain" : "readback", action);
      }
    },
  });
};
