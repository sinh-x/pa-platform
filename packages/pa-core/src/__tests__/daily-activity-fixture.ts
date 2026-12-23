import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { createDeploymentTaskSnapshot, writeDeploymentTaskSnapshot, type DeploymentTask } from "../deploy/task-snapshot.js";
import { appendRegistryEvent, closeDb } from "../registry/index.js";
import { resolveLocalDay, type LocalDay } from "../daily-activity/local-day.js";
import type { AuditEntry } from "../tickets/types.js";
import type { RegistryEvent } from "../types.js";

export const ZONE = "Asia/Ho_Chi_Minh";

/** A Vietnam clock time in December 2026. */
export const ict = (day: number, time: string) => new Date(`2026-12-${String(day).padStart(2, "0")}T${time}+07:00`).toISOString();

/** One December day in Vietnam, seen at `now`. */
export function dayOf(day: number, now: string): LocalDay {
  const resolved = resolveLocalDay({ date: `2026-12-${String(day).padStart(2, "0")}`, timezone: ZONE, now: new Date(now) });
  if (!resolved.ok) throw new Error(resolved.reason);
  return resolved.day;
}
/** After every invented event, so that a file's own time never decides a test by accident. */
const LATER = new Date("2027-01-31T00:00:00Z");

/** Must never appear in a result. */
export const AUTHOR = "private-author";

/** A disposable PA home with its own registry, configuration and repositories.
 * Nothing here can reach the operator's registry: every path that PA resolves
 * is redirected under one temporary folder, which is removed after the test. */
export function activityFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "daily-activity-")));
  const registry = join(root, "usage", "deployments", "registry.db");
  const config = join(root, "config");
  const env: Record<string, string> = {
    PA_AI_USAGE_HOME: join(root, "usage"),
    PA_REGISTRY_DB: registry,
    PA_PLATFORM_CONFIG: config,
    PA_PLATFORM_HOME: config,
    XDG_CONFIG_HOME: join(root, "xdg"),
  };
  const before = new Map(Object.keys(env).map(name => [name, process.env[name]]));
  closeDb();
  Object.assign(process.env, env);
  t.after(() => {
    closeDb();
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(dirname(registry), { recursive: true });
  mkdirSync(config, { recursive: true });

  const gitAt = (time: string | undefined, cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...(time ? { GIT_AUTHOR_DATE: time, GIT_COMMITTER_DATE: time } : {}), GIT_AUTHOR_NAME: AUTHOR, GIT_AUTHOR_EMAIL: `${AUTHOR}@example.invalid`, GIT_COMMITTER_NAME: AUTHOR, GIT_COMMITTER_EMAIL: `${AUTHOR}@example.invalid`, PATH: process.env["PATH"], HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  const git = (cwd: string, ...args: string[]) => gitAt(undefined, cwd, ...args);
  const deployments = dirname(registry), tickets = join(root, "usage", "tickets"), audit = join(tickets, "audit.jsonl");
  const write = (path: string, content: string, time: Date | string = LATER) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    utimesSync(path, new Date(time), new Date(time));
    return path;
  };
  return {
    root, registry, git, gitAt, audit, write,
    /** An empty commit on the current branch, at one time. Returns its full ID. */
    commit(cwd: string, subject: string, time: string) {
      gitAt(time, cwd, "commit", "-q", "--allow-empty", "-m", subject);
      return git(cwd, "rev-parse", "HEAD").trim();
    },
    folder: (deploymentId: string) => join(deployments, deploymentId),
    /** Raw activity log lines. Objects become JSON, strings stay as they are. */
    log(deploymentId: string, lines: (object | string)[], time?: string) {
      return write(join(deployments, deploymentId, "activity.jsonl"), lines.map(line => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join(""), time);
    },
    tasks(deploymentId: string, tasks: Partial<DeploymentTask>[]) {
      const path = join(deployments, deploymentId, "deployment-tasks.json");
      mkdirSync(dirname(path), { recursive: true });
      writeDeploymentTaskSnapshot(path, createDeploymentTaskSnapshot({ deploymentId, nextId: tasks.length + 1,
        tasks: tasks.map((task, index) => ({ id: index + 1, order: index + 1, text: "Invented task", status: "completed", dependencies: [], ...task })) }));
      utimesSync(path, LATER, LATER);
      return path;
    },
    /** A ticket file. Only the fields that the reader uses are realistic. */
    ticket(id: string, project: string, fields: object = {}) {
      return write(join(tickets, `${id}.json`), JSON.stringify({ id, project, title: `Invented ${id}`, status: "implementing", ...fields }));
    },
    change(ticketId: string, action: AuditEntry["action"], timestamp: string | undefined, changes: object = {}, actor = "sinh") {
      mkdirSync(tickets, { recursive: true });
      appendFileSync(audit, `${JSON.stringify({ ticket_id: ticketId, action, actor, timestamp, changes })}\n`);
    },
    /** An approval file as PA's document owner writes it. `decision-1` is short for a whole ID. */
    approval(ticketId: string, project: string, name: string, recordedAt: string, fields: object = {}) {
      const decisionId = name.replace(/^decision-(\d)$/, "decision-$1$1$1$1$1$1$1$1-0000-4000-8000-000000000000");
      return write(join(root, "usage", "agent-teams", "requirements", "artifacts", "approvals", ticketId, `${decisionId}.json`), JSON.stringify({
        schemaVersion: "pa-document-approval/v1", decisionId, repository: { key: project, root: "/invented/private" }, ticket: ticketId, decision: "approved", operation: "capture",
        revokes: null, scope: { content: true, publish: false, queue: false }, principal: { id: "local-uid:1000" }, deploymentId: "d-0000aa", recordedAt, native: { requestRevision: 1 }, ...fields }));
    },
    /** Replace the registered projects. JSON is valid YAML. */
    register(repos: Record<string, { path: string; prefix?: string }>) {
      writeFileSync(join(config, "config.yaml"), JSON.stringify({ repos }));
    },
    repository(name: string): string {
      const path = join(root, "repos", name);
      mkdirSync(path, { recursive: true });
      git(path, "init", "-q", "-b", "develop");
      // Long before every invented day, so that it is nobody's work of the day.
      gitAt("2026-01-01T00:00:00Z", path, "commit", "-q", "--allow-empty", "-m", "start");
      return path;
    },
    event(deploymentId: string, event: RegistryEvent["event"], timestamp: string, fields: Partial<RegistryEvent> = {}) {
      appendRegistryEvent({ team: "builder", ...fields, deployment_id: deploymentId, event, timestamp });
    },
  };
}
