// PAP-406 V-6: the Builder Manager repository write guard, as a pure decision.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILDER_WRITER_CLAIM_SCHEMA, REPOSITORY_WRITE_GUARD, REPOSITORY_WRITE_GUARD_ENV, REPOSITORY_WRITE_GUARD_SCHEMA,
  activeWriterCheckout, evaluateRepositoryWriteGuard, evaluateRepositoryWriteGuardFromEnvironment, parseBuilderWriterClaim,
  parseRepositoryWriteGuardConfig, shellWriteTargets,
  type BuilderWriterClaim, type RepositoryWriteGuardCall, type RepositoryWriteGuardConfig, type RepositoryWriteGuardDecision, type RepositoryWriteGuardFiles,
} from "../policies/repository-write-guard.js";

const HOME = "/home/u";
const ROOT = "/repos/app";
const WORKTREE = "/pool/1/app";
const HOME_ROOT = "/home/u/work/site";
const DEPLOYMENT = "/repos/app/deployments/d-aaaaaa";
const OUTSIDE = "/tmp/work";
const CLAIM_PATH = "/state/d-aaaaaa/builder-writer.claim.json";
const LEASE_PATH = "/pool/1/app/.git-lease/implement.json";
const GUARD_PATH = "/state/d-aaaaaa/repository-write-guard.json";

const CONFIG: RepositoryWriteGuardConfig = {
  schemaVersion: REPOSITORY_WRITE_GUARD_SCHEMA, deploymentId: "d-aaaaaa", roots: [ROOT, WORKTREE, HOME_ROOT], allowRoots: [DEPLOYMENT], claimPath: CLAIM_PATH,
};

const CLAIM: BuilderWriterClaim = {
  schemaVersion: BUILDER_WRITER_CLAIM_SCHEMA, deploymentId: "d-aaaaaa", ticket: "PAP-1", repoKey: "app", repoRoot: ROOT, checkout: WORKTREE,
  leasePath: LEASE_PATH, ownershipToken: "token-1", claimedAt: "2026-12-10T00:00:00.000Z",
};
const LEASE = { deploymentId: "d-aaaaaa", ownershipToken: "token-1", worktreeRoot: WORKTREE };

/** In-memory file view: nothing exists unless listed; symlinks resolve through `links`. */
function fakeFiles(texts: Record<string, string> = {}, links: Record<string, string> = {}): RepositoryWriteGuardFiles {
  return {
    readText: path => texts[path],
    exists: path => path in texts,
    realpath: (path) => {
      if (path in links) return links[path]!;
      throw new Error("ENOENT");
    },
  };
}

const NO_FILES = fakeFiles();
const NO_LEASE = Symbol("no lease file");
const claimed = (claim: unknown = CLAIM, lease: unknown = LEASE): RepositoryWriteGuardFiles =>
  fakeFiles({ [CLAIM_PATH]: typeof claim === "string" ? claim : JSON.stringify(claim), ...(lease === NO_LEASE ? {} : { [LEASE_PATH]: typeof lease === "string" ? lease : JSON.stringify(lease) }) });

const UNREADABLE = "unreadable" as const;
type Guard = RepositoryWriteGuardConfig | typeof UNREADABLE;
const guard = (config: Guard): RepositoryWriteGuardConfig | undefined => config === UNREADABLE ? undefined : config;
function write(path: string, cwd?: string, files = NO_FILES, config: Guard = CONFIG): RepositoryWriteGuardDecision {
  return evaluateRepositoryWriteGuard(guard(config), { kind: "write", path, ...(cwd ? { cwd } : {}) }, files, HOME);
}
function shell(command: string, cwd = OUTSIDE, files = NO_FILES, config: Guard = CONFIG): RepositoryWriteGuardDecision {
  return evaluateRepositoryWriteGuard(guard(config), { kind: "shell", command, cwd }, files, HOME);
}
function refused(decision: RepositoryWriteGuardDecision, pattern?: RegExp, label?: string): void {
  assert.equal(decision.allowed, false, label ?? "expected a refusal");
  assert.equal(decision.code, REPOSITORY_WRITE_GUARD, label);
  assert.ok(decision.reason?.startsWith(`${REPOSITORY_WRITE_GUARD}: `), label);
  assert.doesNotMatch(decision.reason ?? "", /[\u0000-\u001f\u007f]/);
  assert.ok((decision.reason ?? "").length <= 700);
  if (pattern) assert.match(decision.reason ?? "", pattern, label);
}
function allowed(decision: RepositoryWriteGuardDecision, label?: string): void {
  assert.deepEqual(decision, { allowed: true }, label ?? "expected the call to be allowed");
}
const paths = (command: string, cwd = OUTSIDE): string[] => shellWriteTargets(command, cwd, HOME).map(target => target.path);

test("write tool: a path inside a registered root is refused, everything else is allowed", () => {
  refused(write(`${ROOT}/src/a.ts`), /The file write to \/repos\/app\/src\/a\.ts was not run: it is inside repository checkout \/repos\/app, and a Builder Manager does not write repository files/);
  refused(write(ROOT), /inside repository checkout \/repos\/app/);
  refused(write(`${WORKTREE}/README.md`), /inside repository checkout \/pool\/1\/app/);
  refused(write(`${ROOT}/sub/../src/a.ts`), /\/repos\/app\/src\/a\.ts/);
  allowed(write(`${DEPLOYMENT}/notes.md`), "deployment directory inside a root");
  allowed(write(DEPLOYMENT));
  allowed(write("/tmp/scratch/notes.md"));
  allowed(write("/repos/application/src/a.ts"), "a sibling that only shares the prefix is not inside the root");
  allowed(write("/repos"), "a parent of a root is not inside it");
});

test("write tool: relative paths resolve against cwd, and ~ and $HOME expand", () => {
  refused(write("src/a.ts", ROOT), /\/repos\/app\/src\/a\.ts/);
  refused(write("../app/src/a.ts", "/repos/other"), /\/repos\/app\/src\/a\.ts/);
  allowed(write("notes.md", OUTSIDE));
  allowed(write("../../tmp/notes.md", ROOT));
  allowed(write("deployments/d-aaaaaa/notes.md", ROOT));
  refused(write("~/work/site/index.html"), /\/home\/u\/work\/site\/index\.html/);
  refused(write("$HOME/work/site/index.html"), /inside repository checkout \/home\/u\/work\/site/);
  refused(write("${HOME}/work/site/index.html"));
  allowed(write("~/notes.md"));
});

test("write tool: symlinks are resolved on the deepest existing ancestor", () => {
  const files = fakeFiles({}, { "/tmp/link": ROOT, "/tmp/plain": "/tmp/plain" });
  refused(write("/tmp/link/new/file.ts", undefined, files), /\/repos\/app\/new\/file\.ts/);
  allowed(write("/tmp/plain/new/file.ts", undefined, files));
});

test("a linked worktree created after launch is guarded through its .git pointer", () => {
  const files = fakeFiles({ "/pool/2/app/.git": "gitdir: /repos/app/.git/worktrees/app2\n", "/pool/3/other/.git": "gitdir: /repos/unregistered/.git/worktrees/other\n" });
  refused(write("/pool/2/app/src/a.ts", undefined, files), /inside repository checkout \/pool\/2\/app/);
  refused(shell("touch src/a.ts", "/pool/2/app", files));
  allowed(write("/pool/3/other/src/a.ts", undefined, files), "a worktree of an unregistered repository is not guarded");
});

test("shell: output redirections into a root are refused", () => {
  for (const command of [
    `echo x > ${ROOT}/f`, `echo x >> ${ROOT}/f`, `echo x >${ROOT}/f`, `echo x>>${ROOT}/f`, `echo x 2> ${ROOT}/err.log`, `echo x &> ${ROOT}/all.log`,
    `echo x >| ${ROOT}/f`, `echo x 1>${ROOT}/f`, `git log > ${ROOT}/log.txt`, `ls > /tmp/a; echo x > ${ROOT}/f`, `echo x > /tmp/a > ${ROOT}/f`,
  ]) refused(shell(command), /Shell output redirection to \/repos\/app\//, command);
  for (const command of [
    "echo x > /tmp/out.txt", "echo x >> out.txt", `ls ${ROOT} > /dev/null 2>&1`, `ls ${ROOT} 2>/dev/null`, `cat ${ROOT}/f >&2`, `cat < ${ROOT}/f`,
    `echo "a > ${ROOT}/f"`, `echo 'a >> ${ROOT}/f'`, `echo x > ${DEPLOYMENT}/out.txt`,
  ]) allowed(shell(command), command);
  refused(shell("echo x > notes.txt", ROOT), /\/repos\/app\/notes\.txt/);
  allowed(shell("echo x > deployments/d-aaaaaa/notes.txt", ROOT));
});

test("shell: file commands that write into a root are refused", () => {
  const cases: Array<[string, RegExp]> = [
    [`echo x | tee ${ROOT}/f`, /Shell command tee on \/repos\/app\/f/],
    [`echo x | tee -a ${ROOT}/f`, /Shell command tee on/],
    [`sed -i 's/a/b/' ${ROOT}/f`, /Shell in-place edit \(sed\) of \/repos\/app\/f/],
    [`sed -i.bak -e 's/a/b/' ${ROOT}/f`, /Shell in-place edit \(sed\) of \/repos\/app\/f/],
    [`sed --in-place 's/a/b/' ${ROOT}/f`, /in-place edit/],
    [`perl -pi -e 's/a/b/' ${ROOT}/f`, /Shell in-place edit \(perl\) of \/repos\/app\/f/],
    [`rm -rf ${ROOT}/src`, /Shell command rm on \/repos\/app\/src/],
    [`/bin/rm ${ROOT}/f`, /Shell command rm on/],
    [`mv /tmp/a ${ROOT}/a`, /Shell command mv on \/repos\/app\/a/],
    [`mv ${ROOT}/a /tmp/a`, /Shell command mv on \/repos\/app\/a/],
    [`cp /tmp/a ${ROOT}/a`, /Shell command cp into \/repos\/app\/a/],
    [`cp -r /tmp/dir ${ROOT}`, /Shell command cp into \/repos\/app/],
    [`touch ${ROOT}/f`, /Shell command touch on/],
    [`mkdir -p ${ROOT}/new/dir`, /Shell command mkdir on \/repos\/app\/new\/dir/],
    [`chmod +x ${ROOT}/run.sh`, /Shell command chmod on/],
    [`ln -s /tmp/a ${ROOT}/a`, /Shell command ln into/],
    [`rsync -a /tmp/dir/ ${ROOT}/dir/`, /Shell command rsync into/],
    [`dd if=/dev/zero of=${ROOT}/blob bs=1 count=1`, /Shell command dd into \/repos\/app\/blob/],
    [`FOO=1 touch ${ROOT}/f`, /touch/],
    [`sudo touch ${ROOT}/f`, /touch/],
    [`timeout 5 touch ${ROOT}/f`, /touch/],
    [`env touch ${ROOT}/f`, /touch/],
    [`true && touch ${ROOT}/f`, /touch/],
    [`false || touch ${ROOT}/f`, /touch/],
    [`(touch ${ROOT}/f)`, /touch/],
    [`echo $(touch ${ROOT}/f)`, /touch/],
    ["touch ~/work/site/f", /\/home\/u\/work\/site\/f/],
    ["touch $HOME/work/site/f", /\/home\/u\/work\/site\/f/],
    [`touch "${ROOT}/my file.txt"`, /\/repos\/app\/my file\.txt/],
    [`touch '${ROOT}/my file.txt'`, /\/repos\/app\/my file\.txt/],
    [`touch ${ROOT}/my\\ file.txt`, /\/repos\/app\/my file\.txt/],
    [`echo x > "${ROOT}/my file.txt"`, /Shell output redirection to \/repos\/app\/my file\.txt/],
  ];
  for (const [command, pattern] of cases) refused(shell(command), pattern, command);
  refused(shell("patch -p1 < /tmp/fix.diff", ROOT), /Shell command patch in \/repos\/app/);
  refused(shell("touch f", ROOT));
});

test("shell: reads and writes outside every root are allowed", () => {
  for (const command of [
    `cat ${ROOT}/f`, `ls -la ${ROOT}`, `grep -rn foo ${ROOT}/src`, `head -5 ${ROOT}/README.md | wc -l`, `sed -n '1,5p' ${ROOT}/f`, `sed 's/a/b/' ${ROOT}/f`,
    `cp ${ROOT}/a /tmp/a`, `rsync -a ${ROOT}/ /tmp/copy/`, "touch /tmp/f", "mkdir -p /tmp/a/b", "rm -rf /tmp/a", "mv /tmp/a /tmp/b", `diff ${ROOT}/a ${WORKTREE}/a`,
    `touch ${DEPLOYMENT}/f`, `cp ${ROOT}/a ${DEPLOYMENT}/a`, `find ${ROOT} -name '*.ts'`, "",
  ]) allowed(shell(command), command);
  for (const command of ["cat f", "ls", "grep -rn foo ."]) allowed(shell(command, ROOT), command);
});

test("shell: cd changes the directory later relative targets resolve against", () => {
  refused(shell(`cd ${ROOT} && echo x > f`), /Shell output redirection to \/repos\/app\/f/);
  refused(shell(`cd ${ROOT}; touch f`), /\/repos\/app\/f/);
  refused(shell(`cd ${ROOT}\ntouch sub/f`), /\/repos\/app\/sub\/f/);
  refused(shell(`cd /repos && cd app && rm f`), /\/repos\/app\/f/);
  refused(shell("cd ~/work/site && touch f"), /\/home\/u\/work\/site\/f/);
  refused(shell(`pushd ${ROOT} && touch f`), /\/repos\/app\/f/);
  allowed(shell("cd /tmp && echo x > f", ROOT));
  allowed(shell(`cd ${ROOT} && cat f && cd /tmp && touch f`));
  assert.deepEqual(paths(`cd ${ROOT} && echo x > f && touch g`), [`${ROOT}/f`, `${ROOT}/g`]);
});

test("shell: git writes are refused in a root, git reads are allowed", () => {
  for (const command of ["git commit -m msg", "git add .", "git checkout -b topic", "git reset --hard", "git stash", "git push", "git merge develop", "git branch -D topic", "git branch topic", "git tag v1", "git worktree add ../x", "git -c user.name=x commit -m msg"]) {
    refused(shell(command, ROOT), /Shell command git \S+ in \/repos\/app was not run/, command);
    allowed(shell(command, OUTSIDE), `${command} outside every root`);
  }
  refused(shell(`git -C ${ROOT} add .`), /Shell command git add in \/repos\/app/);
  refused(shell(`git -C ${ROOT} commit -m "a message"`), /Shell command git commit in \/repos\/app/);
  refused(shell("git -C app commit -m msg", "/repos"), /in \/repos\/app/);
  refused(shell(`git --work-tree=${ROOT} checkout -- .`), /Shell command git checkout in \/repos\/app/);
  refused(shell(`cd ${ROOT} && git commit -m msg`), /git commit/);
  for (const command of [
    "git status", "git status --short", "git log --oneline -5", "git diff", "git diff HEAD~1 -- src", "git show HEAD", "git rev-parse HEAD", "git ls-files", "git blame f",
    "git branch", "git branch -a", "git branch --show-current", "git tag", "git tag -l", "git remote -v", "git stash list", "git worktree list", "git config --get user.name", "git",
  ]) allowed(shell(command, ROOT), command);
  allowed(shell(`git -C ${ROOT} status`));
  allowed(shell(`git -C ${ROOT} log --oneline | head -3`));
});

test("shell: nested shells are parsed, heredoc bodies are not", () => {
  refused(shell(`bash -c 'echo x > ${ROOT}/f'`), /Shell output redirection to \/repos\/app\/f/);
  refused(shell(`bash -c "cd ${ROOT} && touch f"`), /\/repos\/app\/f/);
  refused(shell(`sh -lc 'git -C ${ROOT} commit -m x'`), /git commit/);
  refused(shell(`bash -c "bash -c 'touch ${ROOT}/f'"`), /touch/);
  refused(shell(`eval "touch ${ROOT}/f"`), /touch/);
  refused(shell("bash -c 'touch f'", ROOT), /\/repos\/app\/f/);
  allowed(shell(`bash -c 'cat ${ROOT}/f'`));
  allowed(shell(`bash ${ROOT}/script.sh`), "running a script is not a recognisable write");

  allowed(shell(`cat <<EOF\nrm -rf ${ROOT}\necho x > ${ROOT}/f\nEOF`));
  allowed(shell(`cat > /tmp/out.txt <<'EOF'\ntouch ${ROOT}/f\ngit -C ${ROOT} commit -m x\nEOF`));
  allowed(shell(`cat <<-EOF\n\ttouch ${ROOT}/f\n\tEOF\nls ${ROOT}`));
  refused(shell(`cat > ${ROOT}/f <<EOF\nbody\nEOF`), /Shell output redirection to \/repos\/app\/f/);
  refused(shell(`cat <<EOF\nbody\nEOF\ntouch ${ROOT}/f`), /touch/, "a command after the heredoc is still read");
  assert.deepEqual(paths(`cat <<EOF > /tmp/a\ntouch ${ROOT}/f\nEOF\ntouch /tmp/b`), ["/tmp/a", "/tmp/b"]);
});

test("guard configured but unreadable: every write-class call is refused, reads still pass", () => {
  refused(write("/tmp/anything.txt", undefined, NO_FILES, UNREADABLE), /The file write to \/tmp\/anything\.txt was not run: the Manager write guard could not read its repository list, so every write is refused/);
  refused(shell("echo x > /tmp/out.txt", OUTSIDE, NO_FILES, UNREADABLE), /could not read its repository list/);
  refused(shell("git commit -m x", OUTSIDE, NO_FILES, UNREADABLE));
  allowed(shell(`cat ${ROOT}/f`, OUTSIDE, NO_FILES, UNREADABLE));
  allowed(shell("git status", ROOT, NO_FILES, UNREADABLE));
});

test("from the environment: unset means no decision; a set but unusable guard file fails closed", () => {
  const call: RepositoryWriteGuardCall = { kind: "write", path: `${ROOT}/src/a.ts` };
  const outside: RepositoryWriteGuardCall = { kind: "write", path: "/tmp/notes.md" };
  const read: RepositoryWriteGuardCall = { kind: "shell", command: `cat ${ROOT}/f`, cwd: OUTSIDE };
  allowed(evaluateRepositoryWriteGuardFromEnvironment({}, call, NO_FILES));
  allowed(evaluateRepositoryWriteGuardFromEnvironment({ [REPOSITORY_WRITE_GUARD_ENV]: "" }, call, NO_FILES));

  const env = { [REPOSITORY_WRITE_GUARD_ENV]: GUARD_PATH };
  const unusable: Record<string, RepositoryWriteGuardFiles> = {
    missing: NO_FILES,
    "unreadable (reader throws nothing, returns undefined)": { ...NO_FILES, readText: () => undefined },
    "not JSON": fakeFiles({ [GUARD_PATH]: "{ not json" }),
    "JSON null": fakeFiles({ [GUARD_PATH]: "null" }),
    "wrong schema": fakeFiles({ [GUARD_PATH]: JSON.stringify({ ...CONFIG, schemaVersion: "pa-repository-write-guard/v0" }) }),
    "empty roots": fakeFiles({ [GUARD_PATH]: JSON.stringify({ ...CONFIG, roots: [] }) }),
    "relative root": fakeFiles({ [GUARD_PATH]: JSON.stringify({ ...CONFIG, roots: ["repos/app"] }) }),
    "missing allowRoots": fakeFiles({ [GUARD_PATH]: JSON.stringify({ ...CONFIG, allowRoots: undefined }) }),
    "relative claim path": fakeFiles({ [GUARD_PATH]: JSON.stringify({ ...CONFIG, claimPath: "claim.json" }) }),
    "missing deployment": fakeFiles({ [GUARD_PATH]: JSON.stringify({ ...CONFIG, deploymentId: undefined }) }),
  };
  for (const [name, files] of Object.entries(unusable)) {
    refused(evaluateRepositoryWriteGuardFromEnvironment(env, call, files), /could not read its repository list/, name);
    refused(evaluateRepositoryWriteGuardFromEnvironment(env, outside, files), /could not read its repository list/, `${name}: even outside every root`);
    allowed(evaluateRepositoryWriteGuardFromEnvironment(env, read, files), `${name}: reads are not write-class`);
  }

  const valid = fakeFiles({ [GUARD_PATH]: JSON.stringify(CONFIG) });
  refused(evaluateRepositoryWriteGuardFromEnvironment(env, call, valid), /inside repository checkout \/repos\/app/);
  allowed(evaluateRepositoryWriteGuardFromEnvironment(env, outside, valid));
  allowed(evaluateRepositoryWriteGuardFromEnvironment(env, { kind: "write", path: `${DEPLOYMENT}/notes.md` }, valid));
});

test("parse functions accept only complete records", () => {
  assert.deepEqual(parseRepositoryWriteGuardConfig(JSON.stringify(CONFIG)), CONFIG);
  assert.deepEqual(parseRepositoryWriteGuardConfig(JSON.stringify({ ...CONFIG, allowRoots: [] })), { ...CONFIG, allowRoots: [] });
  for (const text of [undefined, "", "[]", "\"text\"", JSON.stringify({ ...CONFIG, roots: "/repos/app" }), JSON.stringify({ ...CONFIG, roots: [ROOT, 7] }), JSON.stringify({ ...CONFIG, allowRoots: ["relative"] })]) {
    assert.equal(parseRepositoryWriteGuardConfig(text), undefined, String(text));
  }
  assert.deepEqual(parseBuilderWriterClaim(JSON.stringify(CLAIM)), CLAIM);
  assert.equal(parseBuilderWriterClaim(undefined), undefined);
  assert.equal(parseBuilderWriterClaim("{"), undefined);
  assert.equal(parseBuilderWriterClaim("null"), undefined);
  assert.equal(parseBuilderWriterClaim(JSON.stringify({ ...CLAIM, schemaVersion: "pa-builder-writer-claim/v0" })), undefined);
  for (const key of ["deploymentId", "ticket", "repoKey", "repoRoot", "checkout", "leasePath", "ownershipToken", "claimedAt"] as const) {
    assert.equal(parseBuilderWriterClaim(JSON.stringify({ ...CLAIM, [key]: undefined })), undefined, `missing ${key}`);
    assert.equal(parseBuilderWriterClaim(JSON.stringify({ ...CLAIM, [key]: "" })), undefined, `empty ${key}`);
    assert.equal(parseBuilderWriterClaim(JSON.stringify({ ...CLAIM, [key]: 1 })), undefined, `non-string ${key}`);
  }
  assert.equal(parseBuilderWriterClaim(JSON.stringify({ ...CLAIM, checkout: "pool/1/app" })), undefined);
  assert.equal(parseBuilderWriterClaim(JSON.stringify({ ...CLAIM, leasePath: "lease.json" })), undefined);
});

test("a valid writer claim opens its own checkout only", () => {
  const files = claimed();
  assert.equal(activeWriterCheckout(CONFIG, files), WORKTREE);
  allowed(write(`${WORKTREE}/src/a.ts`, undefined, files));
  allowed(write("src/a.ts", WORKTREE, files));
  allowed(shell("echo x > f && git add f && git commit -m work", WORKTREE, files));
  allowed(shell(`git -C ${WORKTREE} commit -m work`, OUTSIDE, files));
  allowed(shell(`cd ${WORKTREE} && sed -i 's/a/b/' f && rm g`, OUTSIDE, files));
  refused(write(`${ROOT}/src/a.ts`, undefined, files), /it is inside repository checkout \/repos\/app, and this Manager holds the writer claim for \/pool\/1\/app only\. Write only inside that checkout\./);
  refused(write(`${HOME_ROOT}/index.html`, undefined, files), /holds the writer claim for \/pool\/1\/app only/);
  refused(shell("git commit -m work", ROOT, files), /holds the writer claim for \/pool\/1\/app only/);
  refused(shell(`cp f ${ROOT}/f`, WORKTREE, files), /Shell command cp into \/repos\/app\/f/);
  refused(shell(`touch f && touch ${ROOT}/f`, WORKTREE, files), /\/repos\/app\/f/, "one refused target refuses the whole command");
  allowed(write("/tmp/notes.md", undefined, files));
  allowed(write(`${DEPLOYMENT}/notes.md`, undefined, files));
});

test("a claim whose lease no longer names this Manager opens nothing", () => {
  const stale: Record<string, RepositoryWriteGuardFiles> = {
    "no claim record": NO_FILES,
    "claim record is not JSON": claimed("{"),
    "claim record is incomplete": claimed({ ...CLAIM, ownershipToken: "" }),
    "claim of another deployment": claimed({ ...CLAIM, deploymentId: "d-bbbbbb" }, { ...LEASE, deploymentId: "d-bbbbbb" }),
    "lease file is gone": claimed(CLAIM, NO_LEASE),
    "lease file is not JSON": claimed(CLAIM, "{"),
    "lease file is JSON null": claimed(CLAIM, "null"),
    "lease held by another deployment": claimed(CLAIM, { ...LEASE, deploymentId: "d-bbbbbb" }),
    "lease has another ownership token": claimed(CLAIM, { ...LEASE, ownershipToken: "token-2" }),
    "lease is for another checkout": claimed(CLAIM, { ...LEASE, worktreeRoot: "/pool/2/app" }),
  };
  for (const [name, files] of Object.entries(stale)) {
    assert.equal(activeWriterCheckout(CONFIG, files), undefined, name);
    refused(write(`${WORKTREE}/src/a.ts`, undefined, files), /a Builder Manager does not write repository files\. Delegate to Implement, or claim the ticket checkout with the builder-writer operation/, name);
    refused(shell("git commit -m work", WORKTREE, files), /inside repository checkout \/pool\/1\/app/, name);
    allowed(shell("git status", WORKTREE, files), name);
  }
});

test("a refusal reason is one bounded line", () => {
  const decision = write(`${ROOT}/${"long-segment/".repeat(80)}file\twith\ncontrol.txt`);
  refused(decision);
  assert.ok(decision.reason!.length <= `${REPOSITORY_WRITE_GUARD}: `.length + 600);
  assert.ok(decision.reason!.endsWith("..."));
});

// Recognisable write forms the parser misses today. Reported on PAP-406; the
// assertions describe the intended behaviour.
test("shell: a write after a shell keyword (then, do, else, {, !) is refused", () => {
  for (const command of [
    `if true; then touch ${ROOT}/f; fi`, `for f in a b; do rm ${ROOT}/$f; done`, `if false; then :; else touch ${ROOT}/f; fi`,
    `{ touch ${ROOT}/f; }`, `! touch ${ROOT}/f`, `while true; do git -C ${ROOT} commit -m x; done`,
  ]) refused(shell(command), undefined, command);
  refused(shell("if ! git diff --quiet; then git commit -am work; fi", ROOT));
});

test("shell: a here-string or a quoted << does not hide the following lines", () => {
  refused(shell(`cat <<< hello\ntouch ${ROOT}/f`));
  refused(shell(`echo "a << b"\ntouch ${ROOT}/f`));
});

test("shell: a backslash-newline continuation directly before a path keeps the path", () => {
  refused(shell(`touch \\\n${ROOT}/f`));
  assert.deepEqual(paths(`touch \\\n${ROOT}/f`), [`${ROOT}/f`]);
});
