import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ACTIVITY_LIMITS, ACTIVITY_SHARES, ActivityBudget } from "../daily-activity/budget.js";
import { collectActivity } from "../daily-activity/collect.js";
import { buildDayView, type ActivityFilters } from "../daily-activity/day-view.js";
import { associateDeploymentTicket, closeDb, getDb } from "../registry/index.js";
import { activityFixture, AUTHOR, dayOf, ict } from "./daily-activity-fixture.js";

const DAY = dayOf(22, ict(22, "23:59:59")), PAST = dayOf(22, ict(24, "12:00:00"));

/** Two registered repositories, whose first commits are long before the day. */
function setup(t: TestContext) {
  const fixture = activityFixture(t), widget = fixture.repository("widget"), gadget = fixture.repository("gadget");
  const all = { widget: { path: widget, prefix: "WID" }, gadget: { path: gadget, prefix: "GAD" } };
  fixture.register(all);
  getDb();
  fixture.write(fixture.audit, "");
  const read = (day = DAY, budget?: ActivityBudget) => {
    closeDb();
    const { records, coverage } = collectActivity(day, budget), git = coverage.find(source => source.source === "git")!;
    return {
      records, git, reasons: git.reasons,
      /** Ticket and association, or the reason why there is no ticket, by commit subject. */
      found: Object.fromEntries(records.commits.map(commit => [commit.subject.state === "available" ? commit.subject.value : commit.sha,
        commit.ticketId === null ? commit.doubt ?? "none" : `${commit.association} ${commit.ticketId}`])),
      totals: (filters?: ActivityFilters) => buildDayView({ day, records, coverage, filters }).totals.commits,
    };
  };
  const head = (cwd: string, ref = "HEAD") => fixture.git(cwd, "rev-parse", ref).trim();
  /** A complete branch link, as PA records it when the branch exists. */
  const branch = (name: string, baseSha: string, fields: object = {}) => ({ repo: "widget", branch: name, state: "materialized", baseSha, headSha: baseSha, linkedAt: ict(22, "09:00:00"), ...fields });
  const claim = (id: string, ...linkedBranches: object[]) => fixture.ticket(id, id.startsWith("GAD") ? "gadget" : "widget", { linkedBranches, updatedAt: ict(22, "20:00:00") });
  return { ...fixture, all, widget, gadget, read, head, branch, claim };
}

/** Put a script in front of Git. `$GIT` is the real one. */
function intercept(t: TestContext, { root, write }: { root: string; write: (path: string, content: string) => string }, script: string): void {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), path = process.env["PATH"];
  chmodSync(write(join(root, "bin", "git"), `#!/bin/sh\nGIT=${real}\n${script}\nexec "$GIT" "$@"\n`), 0o755);
  process.env["PATH"] = `${join(root, "bin")}:${path}`;
  t.after(() => { process.env["PATH"] = path; });
}

test("two checkouts of one commit count once, first inferred and then linked", t => {
  const { root, git, widget, commit, ticket, read, head, branch, claim } = setup(t), base = head(widget), checkout = join(root, "checkout");
  git(widget, "worktree", "add", "-q", "-b", "feature/WID-1-x", checkout);
  const sha = commit(checkout, "Work", ict(22, "10:00:00"));
  git(widget, "worktree", "add", "-q", "--detach", join(root, "second"), sha);
  claim("WID-1", branch("feature/WID-1-x", base));
  const inferred = read();
  assert.deepEqual([inferred.found, inferred.git.state], [{ Work: "inferred WID-1" }, "complete"]);
  for (const filters of [{ repo: "widget" }, { ticket: "WID-1" }]) assert.deepEqual(inferred.totals(filters), { count: { state: "known", value: 1 }, inferred: 1 });

  const linked = { linkedBranches: [branch("feature/WID-1-x", base)], linkedCommits: [{ repo: "widget", sha, timestamp: ict(22, "10:00:00"), linkedAt: ict(23, "10:00:00") }] };
  ticket("WID-1", "widget", linked);
  const confirmed = read(PAST);
  assert.deepEqual(confirmed.found, { Work: "linked WID-1" });
  for (const filters of [{ repo: "widget" }, { ticket: "WID-1" }]) assert.deepEqual(confirmed.totals(filters), { count: { state: "known", value: 1 }, inferred: 0 });
  assert.equal(confirmed.records.commits[0]?.committedAt, ict(22, "10:00:00"));
  // Two recorded links are two facts, and still one commit.
  ticket("GAD-1", "gadget", { linkedCommits: linked.linkedCommits });
  const both = read(PAST);
  assert.deepEqual([both.totals().count, both.records.commits.map(item => item.ticketId).sort(), both.records.tickets.map(item => item.id)], [{ state: "known", value: 1 }, ["GAD-1", "WID-1"], ["GAD-1", "WID-1"]]);
});

test("base, imported, claimed twice and named only: none of them gains a ticket", t => {
  const { git, gitAt, widget, gadget, commit, read, head, branch, claim, ticket, root } = setup(t);
  const base = commit(widget, "Base", ict(22, "09:30:00"));
  git(widget, "switch", "-q", "-c", "side"); commit(widget, "Imported", ict(22, "11:00:00"));
  git(widget, "switch", "-q", "-c", "feature/WID-1-x", base); commit(widget, "Own", ict(22, "10:00:00"));
  gitAt(ict(22, "12:00:00"), widget, "merge", "-q", "--no-ff", "-m", "Merge", "side");
  git(widget, "switch", "-q", "-c", "other", base); commit(widget, "WID-1 named", ict(22, "13:00:00"));
  claim("WID-1", branch("feature/WID-1-x", base));
  const whole = { Base: "imported", Imported: "imported", Own: "inferred WID-1", Merge: "inferred WID-1", "WID-1 named": "message-only" };
  assert.deepEqual(read().found, whole);

  // Another project's claim counts too, and it is not named, even in a filtered view.
  claim("GAD-7", branch("feature/WID-1-x", base));
  const conflict = read();
  assert.deepEqual(conflict.found, { ...whole, Own: "conflict", Merge: "conflict" });
  assert.doesNotMatch(JSON.stringify([conflict.records.commits, conflict.records.tickets]), /GAD-7/);
  assert.equal(conflict.totals({ project: "widget" }).inferred, 0);
  // A ticket that cannot be read might hold such a claim.
  ticket("GAD-7", "gadget", { linkedBranches: "damaged" });
  assert.deepEqual(read().found, { ...whole, Own: "evidence-incomplete", Merge: "evidence-incomplete" });
  claim("GAD-7");
  assert.deepEqual(read().found, whole);

  // The branch of another ticket can hold the commit under its own name.
  git(widget, "branch", "feature/WID-2-y", "feature/WID-1-x");
  assert.deepEqual(read().found["Own"], "shared-branch");
  claim("WID-2", branch("feature/WID-2-y", base));
  assert.deepEqual(read().found["Own"], "conflict");
  // It started from this work, so its own part comes later.
  claim("WID-2", branch("feature/WID-2-y", head(widget, "feature/WID-1-x")));
  assert.deepEqual(read().found, whole);

  // One repository without access is a gap. The other one still counts.
  renameSync(join(gadget, ".git", "objects"), join(root, "hidden"));
  assert.deepEqual([read().found, read().git.state, read().reasons], [whole, "partial", ["source-unreadable"]]);
  renameSync(join(root, "hidden"), join(gadget, ".git", "objects"));
});

test("only a complete, dated branch link gives a ticket", t => {
  const { git, widget, commit, read, head, branch, claim } = setup(t), base = head(widget);
  git(widget, "switch", "-q", "-c", "feature/WID-1-x");
  const early = commit(widget, "Early", ict(22, "08:59:59")); commit(widget, "At link", ict(22, "09:00:00"));
  const outcome = (fields: object, name = "feature/WID-1-x") => { claim("WID-1", branch(name, base, fields)); return Object.values(read().found); };
  assert.deepEqual(outcome({}).sort(), ["before-link", "inferred WID-1"]);
  for (const [weak, fields] of Object.entries({ planned: { state: "planned", headSha: undefined }, "without a base": { baseSha: undefined }, "without a time": { linkedAt: undefined },
    "with a foreign base": { baseSha: "a".repeat(40) }, "with a rewritten head": { headSha: "b".repeat(40) } })) assert.deepEqual(outcome(fields), ["link-incomplete", "link-incomplete"], weak);
  // An older record has no state, but it needs the same proof.
  assert.deepEqual(outcome({ state: undefined, headSha: undefined, sha: early }).sort(), ["before-link", "inferred WID-1"]);
  assert.deepEqual(outcome({}, "feature/WID-1-absent"), ["none", "none"]);
  // Another branch with the same commits needs a real link too. A planned one of the same ticket is not enough.
  git(widget, "branch", "-q", "feature/WID-1-y");
  claim("WID-1", branch("feature/WID-1-x", base), branch("feature/WID-1-y", base, { state: "planned", headSha: undefined }));
  assert.deepEqual(Object.values(read().found), ["shared-branch", "shared-branch"]);
  claim("WID-1", branch("feature/WID-1-x", base), branch("feature/WID-1-y", base));
  assert.deepEqual(Object.values(read().found).sort(), ["before-link", "inferred WID-1"]);
  git(widget, "branch", "-q", "-D", "feature/WID-1-y");
  // A branch that is only another name for this one proves nothing itself.
  git(widget, "symbolic-ref", "refs/heads/alias", "refs/heads/feature/WID-1-x");
  assert.deepEqual(outcome({}, "alias"), ["link-incomplete", "link-incomplete"]);
});

test("a planned link begins when the branch is made, not when it was planned", t => {
  const { git, widget, commit, read, head, branch, claim, ticket, change, audit, write } = setup(t), base = head(widget);
  git(widget, "switch", "-q", "-c", "feature/WID-1-x");
  commit(widget, "Between", ict(22, "10:00:00")); commit(widget, "After", ict(22, "11:00:00"));
  const real = branch("feature/WID-1-x", base), plan = { ...real, state: "planned", headSha: undefined };
  claim("WID-1", real);
  // A refresh of a real link moves nothing.
  change("WID-1", "branch_link_added", ict(22, "12:00:00"), { branch: [real, real] });
  assert.deepEqual(read().found, { Between: "inferred WID-1", After: "inferred WID-1" });
  change("WID-1", "branch_link_added", ict(22, "11:00:00"), { branch: [plan, real] });
  assert.deepEqual(read().found, { Between: "before-link", After: "inferred WID-1" });
  // The ticket moved since, so the log knows it under its old ID.
  claim("WID-1"); claim("WID-3", real);
  assert.deepEqual(read().found, { Between: "before-link", After: "inferred WID-3" });
  // An explicit link does not depend on any of this.
  ticket("WID-3", "widget", { linkedBranches: [real], linkedCommits: [{ repo: "widget", sha: head(widget, "HEAD~1"), linkedAt: ict(22, "13:00:00") }] });
  assert.deepEqual(read().found, { Between: "linked WID-3", After: "inferred WID-3" });
  // A log with a gap may lack such an entry.
  write(audit, "damaged\n");
  assert.deepEqual(read().found, { Between: "linked WID-3", After: "evidence-incomplete" });
});

test("a run that PA closed can still work in its checkout, and one that ended cannot", t => {
  const { root, git, widget, commit, read, head, branch, claim, ticket, event } = setup(t), base = head(widget), checkout = join(root, "checkout");
  git(widget, "worktree", "add", "-q", "-b", "feature/WID-1-x", checkout); commit(checkout, "Own", ict(22, "10:30:00"));
  claim("WID-1", branch("feature/WID-1-x", base)); ticket("WID-2", "widget");
  for (const [end, expected] of [[{ status: "success", exit_code: 0 }, "inferred WID-1"], [{ status: "partial", fallback: true, summary: "Resolved by pa registry sweep (fallback)" }, "conflict"], [{ status: "success" }, "conflict"]] as const) {
    getDb().exec("DELETE FROM registry_events; DELETE FROM deployments");
    event("d-0000a2", "started", ict(22, "09:30:00"), { repo_root: widget, worktree_root: checkout, ticket_id: "WID-2" }); event("d-0000a2", "completed", ict(22, "10:00:00"), end);
    assert.deepEqual(read().found, { Own: expected }, JSON.stringify(end));
  }
});

test("commits brought in by a rebase are not credited, even when only the remote branch shows them", t => {
  const { git, widget, commit, read, head, branch, claim } = setup(t), base = head(widget);
  git(widget, "switch", "-q", "--detach"); const upstream = commit(widget, "Upstream", ict(22, "10:00:00"));
  git(widget, "switch", "-q", "-c", "feature/WID-1-x"); commit(widget, "Own", ict(22, "11:00:00"));
  git(widget, "update-ref", "refs/remotes/origin/develop", upstream);
  git(widget, "update-ref", "refs/remotes/origin/feature/WID-1-x", "HEAD");
  claim("WID-1", branch("feature/WID-1-x", base));
  assert.deepEqual(read().found, { Upstream: "shared-branch", Own: "inferred WID-1" });
});

test("a claim on a branch that is gone still competes, however old its record is", t => {
  const { git, widget, commit, read, head, branch, claim, ticket } = setup(t), base = head(widget);
  git(widget, "switch", "-q", "-c", "feature/WID-1-x"); commit(widget, "Own", ict(22, "10:00:00"));
  git(widget, "switch", "-q", "-c", "feature/WID-2-y"); const gone = commit(widget, "Gone", ict(22, "11:00:00"));
  git(widget, "switch", "-q", "develop"); git(widget, "branch", "-q", "-D", "feature/WID-2-y");
  claim("WID-1", branch("feature/WID-1-x", base));
  claim("WID-2", branch("feature/WID-2-y", base, { headSha: gone }));
  assert.deepEqual(read().found, { Own: "conflict" }, "the object is still here and shows the overlap");
  const pruned = branch("feature/WID-2-y", base, { headSha: "c".repeat(40) });
  claim("WID-2", pruned);
  assert.deepEqual(read().found, { Own: "evidence-incomplete" });
  // The branch can have moved without a change to the ticket.
  for (const updatedAt of [ict(20, "09:00:00"), ict(22, "10:00:00"), ict(22, "10:00:01")]) {
    ticket("WID-2", "widget", { linkedBranches: [pruned], updatedAt });
    assert.deepEqual(read().found, { Own: "evidence-incomplete" }, updatedAt);
  }
  claim("WID-2");
  assert.deepEqual(read().found, { Own: "inferred WID-1" });
});

test("a run of another ticket in the same checkout at that time competes", t => {
  const { root, git, widget, commit, read, head, branch, claim, ticket, event } = setup(t), base = head(widget), checkout = join(root, "checkout");
  git(widget, "worktree", "add", "-q", "-b", "feature/WID-1-x", checkout);
  commit(checkout, "Own", ict(22, "10:00:00")); commit(checkout, "Later", ict(22, "12:00:00"));
  claim("WID-1", branch("feature/WID-1-x", base)); ticket("WID-2", "widget");
  const run = (id: string, ticketId: string) => {
    event(id, "started", ict(22, "09:30:00"), { repo_root: widget, worktree_root: checkout, ticket_id: ticketId });
    event(id, "completed", ict(22, "11:00:00"), { status: "success", exit_code: 0 });
  };
  run("d-0000a1", "WID-1");
  assert.deepEqual(read().found, { Own: "inferred WID-1", Later: "inferred WID-1" });
  run("d-0000a2", "WID-2");
  assert.deepEqual(read().found, { Own: "conflict", Later: "inferred WID-1" });
  // So does a run whose ticket may not be shown.
  getDb().exec("DELETE FROM registry_events WHERE deployment_id = 'd-0000a2'; DELETE FROM deployments WHERE deployment_id = 'd-0000a2'");
  assert.deepEqual(read().found, { Own: "inferred WID-1", Later: "inferred WID-1" });
  run("d-0000a3", "GAD-1");
  const hidden = read();
  assert.deepEqual(hidden.found, { Own: "conflict", Later: "inferred WID-1" });
  assert.doesNotMatch(JSON.stringify(hidden.records), /GAD/);
});

test("what a checkout has now does not hide who made a commit in it", t => {
  const { root, git, gitAt, widget, commit, read, head, branch, claim, ticket, event } = setup(t), base = head(widget), [one, two] = [join(root, "one"), join(root, "two")];
  const add = (path: string, ...args: string[]) => gitAt(ict(22, "08:00:00"), widget, "worktree", "add", "-q", ...args, path);
  add(one, "-b", "feature/WID-1-x"); add(two, "--detach");
  commit(one, "Own", ict(22, "10:00:00"));
  claim("WID-1", branch("feature/WID-1-x", base)); ticket("WID-2", "widget");
  const run = (id: string, path: string, fields: object = {}) => {
    getDb().exec("DELETE FROM registry_events; DELETE FROM deployments");
    event(id, "started", ict(22, "09:30:00"), { repo_root: widget, worktree_root: path, ticket_id: "WID-2", ...fields });
    event(id, "completed", ict(22, "11:00:00"), { status: "success", exit_code: 0 });
  };
  // The other run worked elsewhere, and the log of that checkout shows it.
  run("d-0000a2", two);
  assert.deepEqual(read().found, { Own: "inferred WID-1" });
  // Looking at the commit there is not making it.
  gitAt(ict(22, "10:30:00"), two, "switch", "-q", "--detach", "feature/WID-1-x");
  assert.deepEqual(read().found, { Own: "inferred WID-1" });
  // A run in a subfolder uses the checkout around it.
  mkdirSync(join(one, "deep"));
  for (const path of [one, join(one, "deep")]) {
    run("d-0000a2", path === one ? path : one, path === one ? {} : { worktree_root: undefined, repo: path });
    assert.deepEqual(read().found, { Own: "conflict" }, path);
  }
  gitAt(ict(22, "12:00:00"), one, "switch", "-q", "--detach", base);
  assert.deepEqual(read().found, { Own: "conflict" }, "the checkout is detached now");
  gitAt(ict(22, "12:10:00"), one, "switch", "-q", "-c", "other");
  assert.deepEqual(read().found, { Own: "conflict" }, "the checkout has another branch now");

  // Without a log that covers the time, nobody knows.
  const log = join(widget, ".git", "worktrees", "one", "logs", "HEAD"), lines = readFileSync(log, "utf8").split("\n");
  const own = lines.findIndex(line => line.includes("\tcommit: ")), all = [...lines.keys()].slice(0, -1);
  for (const [kept, expected] of [[all, "conflict"], [all.filter(index => index !== own), "evidence-incomplete"], [all.slice(own + 1), "evidence-incomplete"], [[], "evidence-incomplete"]] as const) {
    writeFileSync(log, kept.map(index => `${lines[index]}\n`).join(""));
    assert.deepEqual(read().found, { Own: expected }, JSON.stringify(kept));
  }
  git(widget, "worktree", "remove", "--force", one);
  assert.deepEqual(read().found, { Own: "evidence-incomplete" }, "the checkout is gone");
  add(one, "--detach");
  assert.deepEqual(read().found, { Own: "evidence-incomplete" }, "a new checkout has the old place");
});

test("a run that had another ticket for a while competes", t => {
  const { root, git, widget, commit, read, head, branch, claim, ticket, event } = setup(t), base = head(widget), checkout = join(root, "checkout");
  git(widget, "worktree", "add", "-q", "-b", "feature/WID-1-x", checkout); commit(checkout, "Own", ict(22, "10:00:00"));
  claim("WID-1", branch("feature/WID-1-x", base)); ticket("WID-2", "widget");
  event("d-0000a1", "started", ict(22, "09:30:00"), { repo_root: widget, worktree_root: checkout, ticket_id: "WID-1" });
  assert.deepEqual(read().found, { Own: "inferred WID-1" });
  for (const [expectedTicketId, ticketId] of [["WID-1", "WID-2"], ["WID-2", "WID-1"]] as const) associateDeploymentTicket({ deploymentId: "d-0000a1", expectedTicketId, ticketId, actor: "sinh", reason: "Invented" });
  const back = read();
  assert.deepEqual([back.found, back.records.sessions.map(run => [run.launchTicket, run.currentTicket])], [{ Own: "conflict" }, [["WID-1", "WID-1"]]]);
});

test("work of a lost branch gains no ticket from the branch that took it over", t => {
  const { git, gitAt, widget, commit, read, head, branch, claim, write } = setup(t), base = head(widget);
  gitAt(ict(22, "08:00:00"), widget, "branch", "-q", "feature/WID-1-x");
  git(widget, "switch", "-q", "-c", "feature/WID-2-y"); commit(widget, "First", ict(22, "10:00:00")); commit(widget, "Second", ict(22, "10:10:00"));
  git(widget, "switch", "-q", "feature/WID-1-x"); gitAt(ict(22, "10:30:00"), widget, "merge", "-q", "--ff-only", "feature/WID-2-y"); commit(widget, "Own", ict(22, "11:00:00"));
  git(widget, "branch", "-q", "-D", "feature/WID-2-y");
  claim("WID-1", branch("feature/WID-1-x", base));
  const expected = { First: "imported", Second: "imported", Own: "inferred WID-1" };
  // The lost branch may have a link that nobody refreshed, or none at all.
  assert.deepEqual(read().found, expected);
  claim("WID-2", branch("feature/WID-2-y", base));
  assert.deepEqual(read().found, expected);
  // A reset and a rebase bring in work in the same way.
  git(widget, "switch", "-q", "--detach", base); const loose = commit(widget, "Loose", ict(22, "12:00:00"));
  git(widget, "switch", "-q", "feature/WID-1-x"); gitAt(ict(22, "12:30:00"), widget, "reset", "-q", "--hard", loose);
  assert.deepEqual(read().found, { Loose: "imported" });
  // Each way to create a commit in place counts.
  git(widget, "switch", "-q", "-c", "side", base); const side = commit(widget, "Picked", ict(20, "10:00:00"));
  git(widget, "switch", "-q", "feature/WID-1-x"); git(widget, "branch", "-q", "-D", "side");
  gitAt(ict(22, "13:00:00"), widget, "cherry-pick", "--allow-empty", side);
  commit(widget, "Draft", ict(22, "13:10:00")); write(join(widget, "note"), "invented"); git(widget, "add", "note"); gitAt(ict(22, "13:20:00"), widget, "commit", "-q", "--amend", "-m", "Amended");
  gitAt(ict(22, "13:30:00"), widget, "revert", "--no-edit", "HEAD");
  assert.deepEqual(read().found, { Loose: "imported", Picked: "inferred WID-1", Amended: "inferred WID-1", 'Revert "Amended"': "inferred WID-1" });

  // Without the branch's own log, nobody knows where they were made.
  rmSync(join(widget, ".git", "logs", "refs", "heads", "feature", "WID-1-x"));
  assert.deepEqual(Object.values(read().found), Array(4).fill("evidence-incomplete"));
});

test("a backup, its rebase and its squash are three commits of their committer day", t => {
  const { git, gitAt, widget, commit, read, head, ticket } = setup(t), base = head(widget);
  const rewrite = (branch: string, time: string) => {
    git(widget, "switch", "-q", "-c", branch, base);
    gitAt(time, widget, "commit", "-q", "--allow-empty", "-m", "Same change", "--date", ict(21, "20:00:00"));
    return head(widget);
  };
  const three = [rewrite("backup/one", ict(22, "10:19:00")), rewrite("work", ict(22, "18:49:00")), rewrite("squash", ict(22, "23:50:00"))];
  git(widget, "switch", "-q", "--detach", base);
  const remote = commit(widget, "Remote only", ict(22, "12:00:00"));
  git(widget, "update-ref", "refs/remotes/origin/work", remote);
  git(widget, "switch", "-q", "develop");
  const today = read();
  assert.deepEqual(today.records.commits.map(item => item.sha).sort(), [...three].sort());
  assert.deepEqual([today.totals().count, today.git.state], [{ state: "known", value: 3 }, "complete"]);
  const yesterday = read(dayOf(21, ict(22, "23:59:59")));
  assert.deepEqual([yesterday.records.commits, yesterday.totals().count], [[], { state: "known", value: 0 }]);
  // An exact link counts for an object that is here, whatever reaches it.
  ticket("WID-1", "widget", { linkedCommits: [{ repo: "widget", sha: remote, timestamp: ict(22, "12:00:00"), linkedAt: ict(22, "13:00:00") }] });
  assert.deepEqual(read().found["Remote only"], "linked WID-1");
  git(widget, "update-ref", "-d", "refs/remotes/origin/work");
  assert.deepEqual(read().found["Remote only"], "linked WID-1");
});

test("a short or missing linked ID confirms nothing", t => {
  const { git, widget, commit, branch, read, head, ticket, root } = setup(t);
  // Enough commits that some share the first four characters. The IDs are the same in every run.
  const at = Date.parse(ict(22, "10:00:00")) / 1000, who = `${AUTHOR} <${AUTHOR}@example.invalid> ${at} +0700`;
  const stream = Array.from({ length: 1200 }, (_, i) => `commit refs/heads/many\ncommitter ${who}\ndata 0\n${i ? "" : `from ${head(widget)}\n`}\n`).join("");
  execFileSync("git", ["fast-import", "--quiet"], { cwd: widget, input: stream });
  const ids = git(widget, "rev-list", "develop..many").trim().split("\n"), prefixes = Map.groupBy(ids, id => id.slice(0, 4));
  const [prefix, twins] = [...prefixes].find(([, found]) => found.length > 1)!;
  const link = (sha: string, from: string, linkedAt: string) => ticket("WID-1", "widget", { linkedCommits: [{ repo: "widget", sha, timestamp: from, linkedAt }] });
  link(prefix, ict(22, "10:00:00"), ict(22, "11:00:00"));
  const short = read();
  assert.equal(short.records.commits.length, 1200, "distinct IDs stay distinct");
  assert.deepEqual([short.records.commits.filter(item => item.ticketId !== null), short.records.commits.filter(item => item.doubt === "link-not-exact").map(item => item.sha), short.reasons], [[], [...twins].sort(), []]);

  // A short link of another ticket competes with a guess. One of the same ticket does not.
  const own = commit(widget, "Own", ict(22, "14:00:00")), base = head(widget, "HEAD~1"), linkedBranches = [branch("develop", base)];
  for (const [other, expected] of [["WID-1", "inferred WID-1"], ["WID-2", "link-not-exact"]] as const) {
    ticket("WID-1", "widget", { linkedBranches }); ticket("WID-2", "widget");
    ticket(other, "widget", { linkedBranches: other === "WID-1" ? linkedBranches : [], linkedCommits: [{ repo: "widget", sha: own.slice(0, 8), linkedAt: ict(22, "15:00:00") }] });
    assert.equal(read().found["Own"], expected);
  }
  ticket("WID-2", "widget");

  // An ID that leads nowhere is a gap only on days when that commit could have been made.
  link("d".repeat(40), ict(22, "10:00:00"), ict(23, "11:00:00"));
  assert.deepEqual([read(PAST).reasons, read(dayOf(21, ict(24, "12:00:00"))).reasons, read(dayOf(24, ict(24, "12:00:00"))).reasons], [["linked-commit-missing"], [], []]);
  // A blob is not a commit.
  link(git(widget, "hash-object", "-w", join(root, "config", "config.yaml")).trim(), ict(22, "10:00:00"), ict(22, "11:00:00"));
  assert.deepEqual([read().totals().inferred, read().reasons], [0, ["linked-commit-missing"]]);
});

test("the day holds both midnights correctly, whatever the order of the history", t => {
  const { root, git, widget, commit, read, head } = setup(t);
  const times = { "Before midnight": ict(21, "23:59:59"), Midnight: ict(22, "00:00:00"), "Last second": ict(22, "23:59:59"), "Next midnight": ict(23, "00:00:00"), "Older child": ict(20, "10:00:00") };
  for (const [subject, time] of Object.entries(times)) commit(widget, subject, time);
  // A detached worktree holds a commit that no branch reaches. Another branch could be an option.
  git(widget, "worktree", "add", "-q", "--detach", join(root, "loose")); commit(join(root, "loose"), "Detached", ict(22, "12:00:00"));
  git(widget, "switch", "-q", "--detach"); git(widget, "update-ref", "refs/heads/--all", commit(widget, "Option", ict(22, "13:00:00"))); git(widget, "switch", "-q", "develop");
  assert.deepEqual([Object.keys(read(PAST).found).sort(), read(PAST).git.state], [["Detached", "Last second", "Midnight", "Option"], "complete"]);
  assert.deepEqual(Object.keys(read(dayOf(23, ict(24, "12:00:00"))).found), ["Next midnight"]);
  // A quiet day in a readable repository is a known zero.
  assert.deepEqual(read(dayOf(10, ict(24, "12:00:00"))).totals().count, { state: "known", value: 0 });
  assert.ok(head(widget));
});

test("only an annotated tag of the day becomes a record, and it claims no publication", t => {
  const { git, gitAt, widget, read } = setup(t);
  gitAt(ict(22, "10:00:00"), widget, "tag", "-a", "v1.2.0", "-m", "Invented private note");
  gitAt(ict(21, "10:00:00"), widget, "tag", "-a", "v1.1.0", "-m", "Older");
  gitAt(ict(22, "11:00:00"), widget, "tag", "-a", "private/path", "-m", "Unusual name");
  git(widget, "tag", "light");
  const { events } = read().records, detail = "It exists in the local repository. No publication is recorded.";
  assert.deepEqual(events.map(event => [event.kind, event.repo, event.ticketId, event.occurredAt, event.action, event.detail.state === "available" && event.detail.value]).sort(), [
    ["delivery", "widget", undefined, ict(22, "10:00:00"), "local tag created", `Tag v1.2.0. ${detail}`], ["delivery", "widget", undefined, ict(22, "11:00:00"), "local tag created", detail]]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test("shallow, damaged and moving histories are gaps, and nothing is inferred from them", t => {
  const fixture = setup(t), { root, git, widget, commit, read, head, branch, claim } = fixture, base = head(widget);
  git(widget, "switch", "-q", "-c", "feature/WID-1-x");
  const middle = commit(widget, "First", ict(22, "10:00:00")), last = commit(widget, "Second", ict(22, "11:00:00"));
  claim("WID-1", branch("feature/WID-1-x", base));
  const doubtful = { First: "evidence-incomplete", Second: "evidence-incomplete" }, object = (id: string) => join(widget, ".git", "objects", id.slice(0, 2), id.slice(2));

  writeFileSync(join(widget, ".git", "shallow"), `${base}\n`);
  assert.deepEqual([read().found, read().reasons], [doubtful, ["history-incomplete"]]);
  rmSync(join(widget, ".git", "shallow"));

  // Git stops at the missing commit. A partial clone must not ask its remote for it.
  git(widget, "config", "remote.origin.url", `ext::sh -c "touch ${root}/contacted"`); git(widget, "config", "remote.origin.promisor", "true"); git(widget, "config", "extensions.partialClone", "origin");
  renameSync(object(middle), join(root, "object"));
  const broken = read();
  assert.deepEqual([broken.reasons, broken.totals().count.state === "known", broken.totals().inferred, existsSync(join(root, "contacted"))], [["history-incomplete"], false, 0, false]);
  renameSync(join(root, "object"), object(middle));
  renameSync(object(last), join(root, "object"));
  assert.deepEqual([read().reasons, read().records.commits], [["history-incomplete"], []], "a branch without its commit");
  renameSync(join(root, "object"), object(last));
  writeFileSync(join(widget, ".git", "refs", "heads", "empty"), "");
  assert.deepEqual([read().found, read().reasons], [doubtful, ["history-incomplete"]]);
  rmSync(join(widget, ".git", "refs", "heads", "empty"));
  assert.deepEqual([read().found, read().reasons], [{ First: "inferred WID-1", Second: "inferred WID-1" }, []]);

  intercept(t, fixture, `case "$PWD $*" in ${widget}*rev-list*--parents*) "$GIT" -c core.logAllRefUpdates=false update-ref refs/heads/moved ${base} 2>/dev/null;; esac`);
  const moved = read();
  assert.deepEqual([moved.found, moved.reasons], [doubtful, ["source-changed"]]);
});

test("a read runs nothing from the repository, contacts nobody, changes nothing and names no one", t => {
  const { root, git, gitAt, widget, commit, read, head, branch, claim, write } = setup(t), marker = join(root, "ran"), base = head(widget);
  git(widget, "switch", "-q", "-c", "feature/WID-1-x"); commit(widget, "Own", ict(22, "10:00:00")); commit(widget, `Look in ${root}`, ict(22, "10:30:00"));
  gitAt(ict(22, "11:00:00"), widget, "tag", "-a", "v1", "-m", "Tag");
  claim("WID-1", branch("feature/WID-1-x", base));
  const program = write(join(root, "program"), `#!/bin/sh\ntouch ${marker}\n`);
  chmodSync(program, 0o755);
  for (const hook of ["post-checkout", "reference-transaction", "post-index-change", "pre-auto-gc"]) chmodSync(write(join(widget, ".git", "hooks", hook), `#!/bin/sh\ntouch ${marker}\n`), 0o755);
  for (const [name, value] of [["core.fsmonitor", program], ["core.pager", program], ["pager.rev-list", "true"], ["gpg.program", program], ["log.showSignature", "true"], ["remote.origin.url", `ext::${program}`], ["remote.origin.promisor", "true"]] as const) git(widget, "config", name, value);
  // The caller's Git variables must not lead the read elsewhere.
  process.env["GIT_DIR"] = join(root, "elsewhere");
  t.after(() => { delete process.env["GIT_DIR"]; });
  const state = () => (readdirSync(widget, { recursive: true }) as string[]).sort().map(name => { const path = join(widget, name), { ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true }); return `${name}:${ino}:${size}:${mtimeNs}:${ctimeNs}`; });
  const before = state(), first = read();
  assert.deepEqual([first.records.commits.length, first.records.events.length, first.reasons, existsSync(marker)], [2, 1, [], false]);
  assert.deepEqual(state(), before);
  assert.deepEqual(read().records, first.records);
  assert.ok(![root, AUTHOR, "example.invalid"].some(text => JSON.stringify([first.records, first.git]).includes(text)));
});

test("a time or size limit ends the Git process and is reported", t => {
  const fixture = setup(t), { root, widget, commit, read } = fixture, pid = join(root, "pid");
  commit(widget, "Own", ict(22, "10:00:00"));
  intercept(t, fixture, `case "$*" in *rev-list*--parents*) if [ -e ${root}/slow ]; then echo $$ > ${pid}; exec sleep 60; fi; if [ -e ${root}/large ]; then echo $$ > ${pid}; exec yes; fi;; esac`);
  for (const [mode, reason] of [["slow", "budget-time"], ["large", "budget-bytes"]] as const) {
    writeFileSync(join(root, mode), "");
    const started = performance.now(), budget = new ActivityBudget({ ...ACTIVITY_LIMITS, collectionMs: 2_500 }), { git, records } = read(DAY, budget);
    assert.ok(performance.now() - started < 4_000, mode);
    assert.deepEqual([git.reasons.includes(reason), git.state === "complete", records.commits], [true, false, []], mode);
    // What was read before the limit counts, although nothing of it is used.
    if (mode === "large") assert.ok(budget.used.bytes >= ACTIVITY_SHARES.git.inputBytes / 2 && budget.used.bytes <= ACTIVITY_SHARES.git.inputBytes + 1024 * 1024, String(budget.used.bytes));
    assert.throws(() => process.kill(Number(readFileSync(pid, "utf8")), 0), { code: "ESRCH" }, mode);
    rmSync(join(root, mode));
  }
});
