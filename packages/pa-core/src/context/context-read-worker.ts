export const CONTEXT_READ_STAGES = ["startup", "registry", "identity", "ticket"] as const;
export const CONTEXT_WORKER_FAILURES = ["registry", "identity", "ticket"] as const;
export const CONTEXT_STAGE_PREFIX = "pa-context-stage:";

// Fixed plain-JS child program shared by source and compiled hosts. No runtime
// transpiler or shell is involved. The parent supplies its resolved core module.
export const CONTEXT_READ_SCRIPT = String.raw`
const { writeSync } = await import("node:fs");
const { observeContextDeployment, readContextTicketSummary, contextText } = await import(process.argv[1]);
const request = JSON.parse(process.argv[2]);
const stages = ${JSON.stringify(CONTEXT_READ_STAGES)};
let phase = stages[0];
const enter = stage => {
  phase = stage;
  writeSync(2, ${JSON.stringify(CONTEXT_STAGE_PREFIX)} + phase + "\n");
};
const send = result => process.stdout.write(JSON.stringify(result));
try {
  const observe = () => observeContextDeployment(request, enter);
  const { location, ...projection } = observe();
  if (request.kind === "deployment") {
    send({ ok: true, value: { ...projection, ...(request.location ? { location } : {}) } });
  } else if (request.kind === "ticket" && request.project === projection.project && request.ticket && request.ticket === projection.ticket) {
    enter("ticket");
    const ticket = readContextTicketSummary(projection.project, request.ticket);
    if (!ticket) throw new Error();
    const after = observe();
    if (after.ticket !== request.ticket || after.project !== projection.project || after.startedAt !== projection.startedAt) throw new Error();
    send({ ok: true, value: Object.fromEntries(Object.entries(ticket).map(([key, value]) => [key, contextText(value)])) });
  } else throw new Error();
} catch {
  send({ ok: false, reason: phase });
}
`;
