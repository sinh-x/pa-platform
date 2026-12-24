import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDb } from "../registry/db.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";

export type StartFailure = "reservation" | "preparation" | "binding" | "tasks" | "unconfirmed";

export function startFailure(id: string, cause: StartFailure) {
  const ref = /^d-[0-9a-f]{6}$/.test(id) ? id : "this launch";
  const binding = cause === "binding";
  const tasks = cause === "tasks";
  const uncertain = cause === "unconfirmed";
  return "PA stopped before starting the runtime.\n" + formatBoundedFiveFieldDiagnostic({
    condition: `PA could not verify the ${uncertain ? "saved start" : binding ? "selected hook connection" : tasks ? "task connection" : "private launch files"} for ${ref}. The runtime did not start`,
    source: uncertain ? "PA deployment registry" : "PA launch preparation",
    reason: uncertain ? "The original write may have succeeded. Without a confirmed record PA cannot track this launch safely"
      : tasks ? "PA could not open a private task connection. The failed launch record and any checkout are retained"
      : binding ? "PA could not confirm the selected release or its private connection. The failed launch record and any checkout are retained"
      : cause === "reservation" ? "PA could not reserve a new private directory. Existing files may belong to another launch"
      : "PA could not confirm the session identity and primer. Prepared files may remain",
    correction: `Ask the PA ${uncertain ? "registry" : "launch"} owner to ${tasks ? "check the installed native module and access to the private session directory" : binding ? "check the selected release and its connection" : "reconcile the original attempt"}. Impact: none for this request. Actor: operator. Approval: none to ask. Prerequisite: the launch reference ${ref}. The owner must verify authority before any repair`,
    resumeAction: "Wait until the owner confirms the original outcome and says a fresh launch is safe. A new launch changes state and PA checks admission again",
  }, 1900);
}

export interface LaunchReceipt {
  deploymentId: string; deployDir: string; cwd: string; team: string;
  binary: string; args: string[]; generation: string; startedAt: string;
  identityFile: string; runtimeName: string; finalCodex?: boolean; ticket?: string;
}

function fingerprint(launch: LaunchReceipt) {
  const { deployDir, cwd, generation, identityFile, runtimeName } = launch;
  const dir = lstatSync(deployDir);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077) throw Error();
  const root = statSync(cwd);
  const digest = createHash("sha256").update(JSON.stringify([launch, dir.dev, dir.ino, realpathSync(cwd), root.dev, root.ino]));
  for (const name of ["primer.md", identityFile, ...(launch.finalCodex ? ["codex-launch.json"] : [])]) {
    const path = join(deployDir, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.uid !== dir.uid || stat.mode & 0o077) throw Error();
    const bytes = readFileSync(path);
    if (name === identityFile) {
      const text = bytes.toString();
      if (runtimeName === "codex" ? text !== generation : text !== generation + "\n") throw Error();
    }
    digest.update(String(bytes.length) + ":").update(bytes);
  }
  return digest.digest("hex");
}

// Keep the existing started event and its invocation note intact. The receipt
// and projection commit together, even if the launcher loses the commit reply.
export function saveStart(launch: LaunchReceipt, emit: () => void) {
  const digest = fingerprint(launch);
  const db = getDb();
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM registry_events WHERE deployment_id = ?").get(launch.deploymentId)) throw Error();
    emit();
    db.prepare("INSERT INTO tracked_launch_receipts (deployment_id, digest) VALUES (?, ?)").run(launch.deploymentId, digest);
  }).immediate();
}

export function verifyStart(launch: LaunchReceipt, claim = false) {
  const db = getDb();
  const digest = fingerprint(launch);
  const rows = db.prepare(`SELECT e.id FROM registry_events e
    JOIN deployments d USING (deployment_id) JOIN tracked_launch_receipts r USING (deployment_id)
    WHERE e.deployment_id = ? AND e.event = 'started' AND d.status = 'running'
    AND e.timestamp = d.started_at AND d.started_at = ? AND d.team = e.team AND d.team = ?
    AND d.repo = e.repo AND d.repo = ? AND d.runtime = e.runtime AND d.runtime = ?
    AND d.repo_root IS e.repo_root AND d.worktree_root IS e.worktree_root
    AND e.ticket_id IS ? AND d.ticket_id IS (SELECT t.ticket_id FROM registry_events t
      WHERE t.deployment_id = e.deployment_id AND t.event IN ('started', 'ticket-associated')
      ORDER BY t.id DESC LIMIT 1)
    AND d.mode IS e.mode AND d.primer = e.primer AND d.primer = ?
    AND r.digest = ? AND (SELECT count(*) FROM registry_events WHERE deployment_id = e.deployment_id AND event = 'started') = 1`)
    .all(launch.deploymentId, launch.startedAt, launch.team, launch.cwd, launch.runtimeName,
      launch.ticket ?? null, `deployments/${launch.deploymentId}/primer.md`, digest);
  if (rows.length !== 1) throw Error();
  if (claim && launch.runtimeName === "codex" &&
      readFileSync(join(launch.deployDir, "codex-outcome"), "utf8") !== launch.generation) throw Error();
  if (claim) writeFileSync(join(launch.deployDir, "runtime.started"), digest, { flag: "wx", mode: 0o600 });
}

/** Seal argv, effective duties and Codex configuration of the confirmed generation after capability discovery. */
export function bindFinalArgs(launch: LaunchReceipt & { duties: string[] }, args: string[], duties: string[]) {
  const db = getDb();
  const final = { ...launch, args, duties, finalCodex: launch.runtimeName === "codex" };
  db.transaction(() => {
    verifyStart(launch);
    if (final.finalCodex) {
      writeFileSync(join(launch.deployDir, "codex-launch.json"), JSON.stringify({
        nonce: launch.generation, cwd: launch.cwd, interactive: !("version" in launch),
        check: duties.includes("codex.tool-check"), statusStart: duties.includes("codex.startup-observation"),
        footer: duties.includes("codex.context-view"),
      }), { flag: "wx", mode: 0o600 });
    }
    const result = db.prepare("UPDATE tracked_launch_receipts SET digest = ? WHERE deployment_id = ? AND digest = ?")
      .run(fingerprint(final), launch.deploymentId, fingerprint(launch));
    if (result.changes !== 1) throw Error();
    verifyStart(final);
  }).immediate();
  Object.assign(launch, final);
}
