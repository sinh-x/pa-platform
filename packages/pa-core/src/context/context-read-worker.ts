export const CONTEXT_READ_STAGES = ["startup", "registry", "identity", "ticket"] as const;
export const CONTEXT_WORKER_FAILURES = ["registry", "identity", "ticket"] as const;
export const CONTEXT_STAGE_PREFIX = "pa-context-stage:";

// Fixed plain-JS child program shared by source and compiled hosts. No runtime
// transpiler or shell is involved. The parent supplies its resolved core module.
export const CONTEXT_READ_SCRIPT = String.raw`
const { writeSync } = await import("node:fs");
const { loadReposYaml, queryReadonlyDeploymentEvents, queryReadonlyDeploymentStatus, readContextTicketSummary } = await import(process.argv[1]);
const request = JSON.parse(process.argv[2]);
const stages = ${JSON.stringify(CONTEXT_READ_STAGES)};
let phase = stages[0];
const enter = index => {
  phase = stages[index];
  writeSync(2, ${JSON.stringify(CONTEXT_STAGE_PREFIX)} + phase + "\n");
};
const send = result => process.stdout.write(JSON.stringify(result));
const text = value => {
  const truncated = value.length > 16384;
  return value.slice(0, 16384).replace(/\r\n?/g, "\n").replace(/\t/g, "    ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?")
    + (truncated ? "\n[truncated]" : "");
};
try {
  const observe = () => {
    enter(1);
    const row = queryReadonlyDeploymentStatus(request.deploymentId, true);
    const start = queryReadonlyDeploymentEvents(request.deploymentId, true).find(event => event.event === "started");
    enter(2);
    const cwd = start?.worktree_root ?? start?.repo;
    if (!row || !start || row.deploy_id !== request.deploymentId || !start.repo_root || row.repo_root !== start.repo_root
      || !cwd || (row.worktree_root ?? row.repo) !== cwd || (request.cwd !== undefined && cwd !== request.cwd)) throw new Error();
    const matches = Object.entries(loadReposYaml()).filter(([, repo]) => repo.path === start.repo_root);
    if (matches.length !== 1) throw new Error();
    return { row, start, cwd, project: matches[0][0] };
  };
  const { row, start, cwd, project } = observe();
  if (request.kind === "deployment") {
    send({ ok: true, value: { status: row.status, ticket: row.ticket_id || undefined, project,
      objective: typeof start.objective === "string" ? text(start.objective) : undefined,
      ...(request.location ? { location: { cwd, root: start.repo_root, team: row.team, mode: row.mode,
        provider: row.provider, model: row.models?.team, launchTicket: start.ticket_id } } : {}) } });
  } else if (request.kind === "ticket" && request.project === project && request.ticket && request.ticket === row.ticket_id) {
    enter(3);
    const ticket = readContextTicketSummary(project, request.ticket);
    if (!ticket) throw new Error();
    const after = observe();
    if (after.row.ticket_id !== request.ticket || after.project !== project) throw new Error();
    send({ ok: true, value: Object.fromEntries(Object.entries(ticket).map(([key, value]) => [key, text(value)])) });
  } else throw new Error();
} catch {
  send({ ok: false, reason: phase });
}
`;
