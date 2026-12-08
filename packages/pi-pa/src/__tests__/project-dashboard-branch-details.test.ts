import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readDashboardTicket, readDashboardTicketIdentity, readProjectDashboardTicket, type RepoEntry } from "@pa-platform/pa-core";
import { DISPLAY_MARKUP } from "./fixtures/dashboard-display.js";
import { branchDetailsReader, parseBranchSelection } from "../project-dashboard-branch-details.js";

const project = "widget-lab", branch = "feature/export-filters", id = "DEMO-42";
function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "branch-details-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "repo"), store = join(dir, "tickets");
  mkdirSync(root); mkdirSync(store);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env["PATH"], GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
  git("init", "-b", "develop");
  git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  const put = (path: string, bytes: string | Buffer) => writeFileSync(join(root, path), bytes);
  const commit = (message: string) => { git("add", "--all"); git("commit", "--quiet", "-m", message); return git("rev-parse", "HEAD"); };
  put("export.txt", "Initial export\n");
  const common = commit("Start export fixture");
  git("branch", branch); put("base.txt", "Base-only change\n");
  const base = commit("Document base"); git("update-ref", "refs/remotes/origin/develop", base);
  git("switch", branch); put("export.txt", "<b>Literal change</b>\n"); commit("Add export filter");
  put("filters.txt", "A filter\n"); const head = commit("Cover filtered exports");
  put("export.txt", "Unstaged text\n"); put("staged.txt", "Staged change\n"); git("add", "staged.txt");
  const entry: RepoEntry = { path: root, developBranch: "develop" }, entries: Record<string, RepoEntry> = { [project]: entry };
  const link = { repo: project, branch, state: "materialized", headSha: common };
  const saveTicket = (linkedBranches: unknown[], key = project) => writeFileSync(join(store, id + ".json"),
    JSON.stringify({ id, project: key, status: "implementing", title: "Export filters", blockedBy: [], linkedBranches }));
  saveTicket([link]);
  const reader = branchDetailsReader({ repositories: () => entries, ticket: (p, i) => readProjectDashboardTicket(p, i, store),
    ticketIdentity: (p, i) => readDashboardTicketIdentity(p, i, store) });
  const compare = (params: Partial<Parameters<typeof reader>[0]> = {}) => reader({ project, branch, ...params }, () => true);
  return { dir, root, store, git, put, commit, common, base, head, entry, entries, link, saveTicket, reader, compare };
}

const short = (sha: string) => sha.slice(0, 12);
function data<T extends Awaited<ReturnType<ReturnType<typeof branchDetailsReader>>>>(value: T) {
  assert.ok(value.state === "complete" || value.state === "partial", JSON.stringify(value));
  return value;
}

test("compares exact, divergent committed tips and shares facts with a revalidated ticket link", async t => {
  const f = fixture(t);
  const snapshot = () => ({ refs: f.git("show-ref"), status: f.git("status", "--porcelain"),
    head: readFileSync(join(f.root, ".git/HEAD"), "utf8"), index: readFileSync(join(f.root, ".git/index")),
    file: readFileSync(join(f.root, "export.txt")), ticket: readFileSync(join(f.store, id + ".json")) });
  const before = snapshot();
  const a = data(await f.compare()), b = data(await f.compare({ ticket: id }));
  assert.equal(a.state, "complete"); assert.deepEqual(a.data, b.data);
  assert.notEqual(a.observation, b.observation);
  assert.deepEqual([a.data.ahead, a.data.behind, a.data.base, a.data.baseSource, a.data.baseId, a.data.head, a.data.ancestor],
    [2, 1, "origin/develop", "origin-tracking", short(f.base), short(f.head), short(f.common)]);
  assert.deepEqual(a.data.commits.map(row => row.subject), ["Cover filtered exports", "Add export filter"]);
  assert.deepEqual(a.data.commits.map(row => [row.author, row.files, row.added, row.deleted]), [["Fixture", 1, 1, 0], ["Fixture", 1, 1, 1]]);
  assert.deepEqual(a.data.files.map(row => row.path), ["export.txt", "filters.txt"]);
  const read = { view: "patch" as const, observation: a.observation, file: a.data.files[0]!.index, offset: 0 };
  const p = await f.compare({ read });
  assert.ok(p.state === "patch" && p.patch.state === "available", JSON.stringify(p));
  assert.ok(p.patch.rows.some(row => row.kind === "add" && row.text === "<b>Literal change</b>"));
  assert.doesNotMatch(JSON.stringify([a, b, p]), /Unstaged|Staged change|base\.txt|example\.invalid|branch-details-/);
  assert.deepEqual(snapshot(), before);
  for (const params of [{ ticket: id, read }, { read: { ...read, file: 39 } }]) {
    const r = await f.compare(params);
    assert.ok(r.state === "unavailable" && r.reason === "observation-changed");
  }
  f.git("update-ref", `refs/heads/${branch}`, f.common);
  const stale = await f.compare({ read });
  assert.ok(stale.state === "unavailable" && stale.reason === "observation-changed");
  f.git("update-ref", `refs/heads/${branch}`, f.head);
  assert.equal(data(await f.compare()).data.head, short(f.head));
  f.saveTicket([{ ...f.link, state: "planned" }, { ...f.link, repo: "docs" }]);
  const unlinked = await f.compare({ ticket: id });
  assert.ok(unlinked.state === "unavailable" && unlinked.reason === "ticket-link-unavailable");
  f.saveTicket([f.link], "docs");
  const moved = await f.compare({ ticket: id });
  assert.ok(moved.state === "unavailable" && moved.reason === "ticket-link-unavailable");
});

test("chooses the same-named fallback, distinguishes bad refs/history, and does not infer merge from an equal tree", async t => {
  const f = fixture(t);
  const unavailable = async (reason: string, params?: Parameters<typeof f.compare>[0]) => {
    const result = await f.compare(params);
    assert.ok(result.state === "unavailable" && result.reason === reason, JSON.stringify(result));
  };
  await unavailable("project-unavailable", { project: "foreign" });
  symlinkSync(f.root, join(f.dir, "alias")); f.entries.alias = { path: join(f.dir, "alias") };
  await unavailable("project-unavailable"); delete f.entries.alias;
  await unavailable("branch-missing", { branch: "missing" });
  f.git("update-ref", "-d", "refs/remotes/origin/develop");
  assert.equal(data(await f.compare()).data.baseSource, "local-fallback");
  delete f.entry.developBranch;
  f.git("update-ref", "refs/remotes/origin/trunk", f.base);
  f.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  assert.equal(data(await f.compare()).data.base, "origin/trunk");
  f.entry.developBranch = ""; f.entry.mainBranch = "main";
  await unavailable("base-missing");
  f.git("update-ref", "refs/heads/main", f.head);
  const equal = data(await f.compare()).data;
  assert.deepEqual([equal.ahead, equal.behind, equal.files, equal.commits], [0, 0, [], []]);
  const tree = f.git("rev-parse", `${f.head}^{tree}`);
  const squash = f.git("commit-tree", tree, "-p", f.base, "-m", "Squash export change");
  f.git("update-ref", "refs/heads/main", squash);
  const squashed = data(await f.compare()).data;
  assert.deepEqual([squashed.ahead, squashed.behind, squashed.files.length], [2, 2, 2]);
  f.git("update-ref", "refs/heads/main", f.git("commit-tree", tree, "-m", "Unrelated root"));
  await unavailable("no-common-base");
  f.git("update-ref", "refs/heads/main", f.git("commit-tree", tree, "-m", "Criss cross one", "-p", f.head, "-p", f.base));
  f.git("update-ref", "refs/heads/cross", f.git("commit-tree", tree, "-m", "Criss cross two", "-p", f.base, "-p", f.head));
  await unavailable("ambiguous-base", { branch: "cross" });
  writeFileSync(join(f.root, ".git/shallow"), `${f.head}\n`);
  await unavailable("history-incomplete");
});

test("displays literal committed content; binary, invalid encoding, size and unsupported file modes stay distinct", async t => {
  const f = fixture(t);
  f.git("reset", "--hard", f.head);
  f.put(".gitattributes", "ordinary.txt diff=fixture\n");
  f.put("binary.bin", Buffer.from([0, 1, 2, 3]));
  f.put("encoding.txt", Buffer.from([0xff, 0x0a]));
  f.put("huge.txt", "long file row\n".repeat(3000));
  f.put("over-budget.txt", "long file row\n".repeat(180000));
  f.put("ordinary.txt", "safe example\n");
  f.put("screened.txt", "ordinary example\n".repeat(300) + DISPLAY_MARKUP + "\n");
  f.put("private.txt", "Location /home/example/private\n");
  symlinkSync("export.txt", join(f.root, "pointer"));
  f.commit("Change file preview fixtures");
  f.git("config", "diff.fixture.command", "false");
  f.git("config", "diff.fixture.textconv", "false");
  f.put(".gitattributes", "binary.bin diff\n"); // dirty attributes must not force text
  const summary = data(await f.compare());
  const patch = async (path: string, state: string) => {
    const file = summary.data.files.find(row => row.path === path);
    assert.ok(file);
    const read = { view: "patch" as const, observation: summary.observation, file: file.index, offset: 0 };
    const response = await f.compare({ read });
    assert.ok(response.state === "patch" && response.patch.state === state, JSON.stringify(response));
    assert.equal(Object.hasOwn(response.patch, "rows"), state === "available");
    if (path === "huge.txt" && response.patch.state === "available") {
      const offset = response.patch.next;
      assert.ok(offset !== null);
      const continuation = await f.compare({ read: { ...read, offset } });
      assert.ok(continuation.state === "patch" && continuation.patch.state === "available");
      const last = response.patch.rows.at(-1), first = continuation.patch.rows[0];
      assert.ok(last?.kind === "add" && first?.kind === "add" && first.new === last.new! + 1);
    }
  };
  for (const [file, state] of [["ordinary.txt", "available"], ["binary.bin", "binary"], ["encoding.txt", "invalid"],
    ["screened.txt", "available"], ["private.txt", "available"], ["huge.txt", "available"], ["over-budget.txt", "limited"], ["pointer", "unsupported"]] as const) await patch(file, state);
});

test("a previously masked materialized ref, filename and metadata agree across both entry paths", async t => {
  const f = fixture(t), matched = "feature/abcdefghijklmnopqrstuvwxyzabcdef", path = ".env";
  f.git("reset", "--hard", f.head);
  f.git("config", "user.name", "Author at https://fixture.example.invalid");
  f.put(path, DISPLAY_MARKUP + "\n"); const commit = f.commit("Inspect " + DISPLAY_MARKUP);
  f.git("branch", matched, commit);
  f.saveTicket([{ ...f.link, branch: matched }]);
  const screened = readDashboardTicket(project, id, f.store);
  assert.ok(screened.state === "available" && screened.data.branches.items[0]?.branch === null);
  const net = data(await f.compare({ branch: matched }));
  const scoped = data(await f.compare({ branch: matched, ticket: id }));
  assert.deepEqual(net.data, scoped.data);
  const file = net.data.files.find(row => row.path === path);
  assert.ok(file);
  for (const [ticket, observation] of [[undefined, net.observation], [id, scoped.observation]] as const) {
    const base = { branch: matched, ...(ticket && { ticket }) };
    const summary = await f.compare({ ...base, read: { view: "files", observation, commit, offset: 0 } });
    assert.ok(summary.state === "files" && summary.page.rows[0]?.path === path);
    for (const revision of [undefined, commit]) {
      const fileIndex = revision ? summary.page.rows[0].index : file.index;
      const patch = await f.compare({ ...base, read: { view: "patch", observation, file: fileIndex, offset: 0, ...(revision && { commit: revision }) } });
      assert.ok(patch.state === "patch" && patch.patch.state === "available" && patch.patch.rows.some(row => row.kind === "add" && row.text === DISPLAY_MARKUP));
    }
    const history = await f.compare({ ...base, read: { view: "touches", observation, file: file.index, offset: 0 } });
    assert.ok(history.state === "touches");
    assert.deepEqual(history.commits.map(row => [row.subject, row.author]), [["Inspect " + DISPLAY_MARKUP, "Author at https://fixture.example.invalid"]]);
  }
});

test("bounded rows preserve counts; changed ticket, registration and refs fail rechecks", async t => {
  const f = fixture(t);
  f.git("reset", "--hard", f.head);
  for (let n = 0; n < 42; n++) f.put(`item-${n}.txt`, "fixture\n");
  f.commit("Many fixture files");
  for (let n = 0; n < 21; n++) f.git("commit", "--allow-empty", "-m", "Another fixture commit");
  const limited = data(await f.compare());
  assert.equal(limited.state, "complete");
  assert.deepEqual([limited.data.files.length, limited.data.commits.length, limited.data.ahead], [40, 20, 24]);
  const observation = limited.observation;
  const commits = await f.compare({ read: { view: "commits", observation, offset: limited.data.commitsNext! } });
  const files = await f.compare({ read: { view: "files", observation, offset: limited.data.filesNext! } });
  assert.ok(commits.state === "commits" && files.state === "files");
  assert.deepEqual([commits.commits.length, commits.next, files.page.rows.length, files.page.next], [4, null, 4, null]);
  assert.deepEqual([...limited.data.commits, ...commits.commits].map(c => c.oid),
    f.git("rev-list", "--topo-order", `${f.base}..HEAD`).split("\n"));
  assert.equal(limited.data.commits[0]?.oid, f.git("rev-parse", "HEAD"));
  assert.equal(commits.commits.at(-1)?.subject, "Add export filter");
  let calls = 0;
  const changed = branchDetailsReader({ repositories: () => { if (++calls === 2) delete f.entries[project]; return f.entries; } });
  const stale = await changed({ project, branch }, () => true);
  assert.ok(stale.state === "unavailable" && stale.reason === "observation-changed");
  f.entries[project] = f.entry;
  calls = 0;
  const moved = branchDetailsReader({ repositories: () => f.entries,
    ticket: (p, i) => readProjectDashboardTicket(p, i, f.store), ticketIdentity: () => ++calls < 3 ? "before" : "after" });
  const lostLink = await moved({ project, branch, ticket: id }, () => true);
  assert.ok(lostLink.state === "unavailable" && lostLink.reason === "observation-changed");
  calls = 0;
  const result = await f.reader({ project, branch }, () => {
    if (++calls === 28) f.git("update-ref", `refs/heads/${branch}`, f.common);
    return true;
  });
  assert.ok(result.state === "unavailable", JSON.stringify(result));
});

test("exact commit diffs retain reverted files, and net file history links only touching branch commits", async t => {
  const f = fixture(t);
  f.git("reset", "--hard", f.head);
  f.put("temporary.txt", "Tracing example\n");
  f.put("export.txt", "<b>Updated literal</b>\n");
  const add = f.commit("Add temporary tracing");
  rmSync(join(f.root, "temporary.txt"));
  const revert = f.commit("Remove temporary tracing");
  const summary = data(await f.compare()), observation = summary.observation;
  assert.equal(summary.data.files.some(row => row.path === "temporary.txt"), false);
  const select = (commit: string) => f.compare({ read: { view: "files", observation, commit, offset: 0 } });
  const a = await select(add), b = await select(revert);
  assert.ok(a.state === "files" && b.state === "files");
  assert.deepEqual(a.page.rows.map(row => [row.path, row.change]), [["export.txt", "M"], ["temporary.txt", "A"]]);
  assert.deepEqual(b.page.rows.map(row => [row.path, row.change]), [["temporary.txt", "D"]]);
  const patch = await f.compare({ read: { view: "patch", observation, commit: revert, file: b.page.rows[0]!.index, offset: 0 } });
  assert.ok(patch.state === "patch" && patch.patch.state === "available" && patch.patch.rows.some(row => row.kind === "delete" && row.text === "Tracing example"));
  const history = await f.compare({ read: { view: "touches", observation, file: summary.data.files[0]!.index, offset: 0 } });
  assert.ok(history.state === "touches", JSON.stringify(history));
  assert.deepEqual(history.commits.map(row => row.subject), ["Add temporary tracing", "Add export filter"]);
  for (const invalid of [f.base, f.common, "9".repeat(40)]) {
    const result = await select(invalid);
    assert.ok(result.state === "unavailable" && result.reason === "observation-changed");
  }
  const named = "feature/PAP-393-dashboard-branch-details";
  f.git("branch", named); f.saveTicket([{ ...f.link, branch: named }]);
  const actual = data(await f.compare({ branch: named, ticket: id }));
  assert.equal(actual.data.head, short(revert));
});

test("merge commit details are first-parent diffs and a merged root compares against the empty tree", async t => {
  const f = fixture(t);
  const tree = f.git("rev-parse", `${f.head}^{tree}`);
  const root = f.git("commit-tree", tree, "-m", "Independent root");
  const merge = f.git("commit-tree", tree, "-p", f.base, "-p", root, "-m", "Merge independent tree");
  f.git("update-ref", `refs/heads/${branch}`, merge);
  const observation = data(await f.compare()).observation;
  const first = await f.compare({ read: { view: "files", observation, offset: 0, commit: merge } });
  const empty = await f.compare({ read: { view: "files", observation, offset: 0, commit: root } });
  assert.ok(first.state === "files" && empty.state === "files", JSON.stringify([first, empty]));
  assert.deepEqual(first.page.rows.map(row => [row.path, row.change]), [["base.txt", "D"], ["export.txt", "M"], ["filters.txt", "A"]]);
  assert.deepEqual(empty.page.rows.map(row => [row.path, row.change]), [["export.txt", "A"], ["filters.txt", "A"]]);
  const patch = await f.compare({ read: { view: "patch", observation, offset: 0, file: 0, commit: root } });
  assert.ok(patch.state === "patch" && patch.patch.state === "available", JSON.stringify(patch));
  assert.ok(patch.patch.rows.some(row => row.kind === "add" && row.text === "<b>Literal change</b>"));
});

test("strict filter grammar has no paths, refs-as-revisions, or extra Git options", () => {
  const query = "project=widget-lab&branch=feature%2Fexport-filters";
  assert.deepEqual(parseBranchSelection(query), { project, branch });
  const observation = "a".repeat(64), next = `&observation=${observation}`;
  assert.deepEqual(parseBranchSelection(query + next + "&view=patch&file=40&offset=301"),
    { project, branch, read: { observation, view: "patch", file: 40, offset: 301 } });
  for (const suffix of ["&branch=develop", "&file=0", "&root=%2Ftmp", "&ticket=demo-1", "&branch=", next + "&file=40",
    next + "&view=files&commit=HEAD", next + "&view=touches&file=0&commit=" + "b".repeat(40), next + "&view=files&offset=0001"]) {
    assert.equal(parseBranchSelection(query + suffix), null);
  }
  for (const value of ["feature/export-filters", "..", "feature%2F..", "--help", "develop%5E", "main.lock", "HEAD", "main~1"]) {
    assert.equal(parseBranchSelection(`project=widget-lab&branch=${value}`), null);
  }
});
