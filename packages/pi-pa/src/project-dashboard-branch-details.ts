import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { findSensitiveMatch, isCanonicalTicketId, isDashboardProjectKey, loadDashboardRepositoryEntries,
  loadSensitivePatterns, readDashboardConfig, readDashboardProjects, readDashboardTicket,
  readDashboardTicketIdentity, screenDashboardBranchName, screenDashboardTicketProse, screenSessionObjective,
  type SensitivePatternSet } from "@pa-platform/pa-core";
import { decodeGitText as decode, privateGitText, projectGitPatch, rawGitPatchPager, type PatchPage } from "./project-dashboard-diff-hunks.js";

export const PROJECT_BRANCH_ROUTE = "/v2/project-branch";
const LIMIT = { ms: 8_000, files: 40, commits: 20, names: 2 * 1024 * 1024, log: 2 * 1024 * 1024, patch: 2 * 1024 * 1024 } as const;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const simplePath = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
export function isDashboardBranchName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 120 && simplePath.test(value)
    && !value.includes("..") && !value.startsWith("-") && value !== "HEAD" && !value.endsWith(".")
    && value.split("/").every(part => !part.startsWith(".") && !part.endsWith(".lock"));
}

type Reason = "project-unavailable" | "ticket-link-unavailable" | "branch-missing" | "base-missing"
  | "history-incomplete" | "no-common-base" | "ambiguous-base" | "observation-changed" | "read-unavailable" | "limit";
class Unavailable extends Error {
  constructor(readonly reason: Reason = "read-unavailable") { super(reason); }
}
type Continuation = { observation: string; offset: number } & (
  | { view: "commits" }
  | { view: "files"; commit?: string }
  | { view: "patch"; file: number; commit?: string }
  | { view: "touches"; file: number }
);
type Selection = { project: string; branch: string; ticket?: string; read?: Continuation };
export function parseBranchSelection(query: string | undefined): Selection | null {
  const p = new URLSearchParams(query);
  if (p.toString() !== query) return null;
  const keys = [...p.keys()], project = p.get("project"), branch = p.get("branch"), ticket = p.get("ticket");
  const view = p.get("view"), observation = p.get("observation"), file = p.get("file"), offset = p.get("offset"), commit = p.get("commit");
  if (new Set(keys).size !== keys.length || keys.some(k => !["project", "branch", "ticket", "observation", "file", "view", "offset", "commit"].includes(k))
    || !isDashboardProjectKey(project) || !isDashboardBranchName(branch) || (ticket !== null && !isCanonicalTicketId(ticket))) return null;
  const selection = { project, branch, ...(ticket !== null && { ticket }) };
  if ([view, observation, file, offset, commit].every(value => value === null)) return selection;
  if (!observation || !/^[a-f0-9]{64}$/.test(observation) || (offset !== null && !/^[1-9]\d{0,6}$/.test(offset))
    || (commit !== null && !OID.test(commit))) return null;
  const page = { observation, offset: Number(offset) };
  if (view === "commits" && file === null && commit === null) return { ...selection, read: { view, ...page } };
  if (view === "files" && file === null) return { ...selection, read: { view, ...page, ...(commit && { commit }) } };
  if (!file || !/^(?:0|[1-9]\d{0,6})$/.test(file)) return null;
  if (view === "patch") return { ...selection, read: { view, ...page, file: Number(file), ...(commit && { commit }) } };
  if (view === "touches" && commit === null) return { ...selection, read: { view, ...page, file: Number(file) } };
  return null;
}

function screenLabel(value: string, patterns: SensitivePatternSet) {
  return !findSensitiveMatch("content", value, patterns) && value.split("/").every(part => {
    const checked = screenSessionObjective(part, patterns);
    return checked.state === "available" && checked.preview === part;
  });
}
/** Fixed local commands only. No inherited Git settings, helpers, network, replacement
 * objects, grafts, text converters, working-tree attributes, or caller-provided options. */
function gitRead(root: string, remaining: () => number, current: () => boolean) {
  return (args: string[], limit: number | ((chunk: Buffer) => boolean) = 4096): Promise<{ code: number; bytes: Buffer }> => {
    const time = remaining();
    if (!current() || time <= 0) throw new Unavailable();
    return new Promise((resolve, reject) => {
      const child = spawn("git", ["--no-replace-objects", "--literal-pathspecs", `--git-dir=${join(root, ".git")}`, `--work-tree=${root}`,
        "-c", "protocol.allow=never", "-c", "core.attributesFile=/dev/null", "-c", "core.commitGraph=false", ...args], {
        cwd: root, detached: true, stdio: ["ignore", "pipe", "ignore"],
        env: { PATH: process.env["PATH"], LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_ATTR_NOSYSTEM: "1", GIT_GRAFT_FILE: "/dev/null", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1",
          GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      });
      let length = 0, pageReady = false, failure: Unavailable | undefined;
      const chunks: Buffer[] = [];
      const terminate = () => {
        if (child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
      };
      const stop = (reason?: Reason) => {
        if (failure) return;
        failure = new Unavailable(reason); terminate();
      };
      const timer = setInterval(() => { if (!current() || remaining() <= 0) stop(); }, Math.min(50, time));
      child.on("error", () => stop());
      child.stdout.on("data", (chunk: Buffer) => {
        if (failure || pageReady) return;
        if (typeof limit === "function") {
          try { if (!limit(chunk)) { pageReady = true; terminate(); } } catch { stop(); }
        } else {
          length += chunk.length;
          if (length > limit) stop("limit"); else chunks.push(chunk);
        }
      });
      child.once("close", code => {
        clearInterval(timer);
        if (failure || (code === null && !pageReady) || !current() || remaining() <= 0) reject(failure ?? new Unavailable());
        else resolve({ code: code ?? 0, bytes: Buffer.concat(chunks, length) });
      });
    });
  };
}
type Git = ReturnType<typeof gitRead>;
const success = async (git: Git, args: string[], limit?: number) => {
  const result = await git(args, limit);
  if (result.code !== 0) throw new Unavailable();
  return result.bytes;
};
const line = (bytes: Buffer) => decode(bytes).replace(/\n$/, "");
async function exactTip(git: Git, ref: string) {
  const exists = await git(["show-ref", "--exists", ref]);
  if (exists.code === 2) return null; // only Git's confirmed missing-ref exit, not any failed read
  if (exists.code !== 0 || (await git(["symbolic-ref", "--quiet", "--no-recurse", ref])).code !== 1) throw new Unavailable();
  const oid = line(await success(git, ["show-ref", "--hash", "--verify", "--", ref]));
  if (!OID.test(oid) || line(await success(git, ["cat-file", "-t", oid])) !== "commit") throw new Unavailable();
  return oid;
}
async function readTips(git: Git, branch: string, develop: string | undefined, main: string | undefined, patterns: SensitivePatternSet) {
  const head = await exactTip(git, `refs/heads/${branch}`);
  if (!head) throw new Unavailable("branch-missing");
  let name = develop;
  if (name === "") name = main ?? "main";
  else if (name === undefined) {
    const sym = await git(["symbolic-ref", "--quiet", "--no-recurse", "refs/remotes/origin/HEAD"]);
    if (sym.code !== 0 && sym.code !== 1) throw new Unavailable();
    const target = sym.code === 0 ? line(sym.bytes) : "";
    const advertised = target.startsWith("refs/remotes/origin/") ? target.slice("refs/remotes/origin/".length) : "";
    name = isDashboardBranchName(advertised) ? advertised : "develop";
  }
  if (!screenDashboardBranchName(name, patterns)) throw new Unavailable();
  const tracking = await exactTip(git, `refs/remotes/origin/${name}`);
  const base = tracking ?? await exactTip(git, `refs/heads/${name}`);
  if (!base) throw new Unavailable("base-missing");
  const source = tracking ? "origin-tracking" as const : "local-fallback" as const;
  return { head, base, source, name: tracking ? `origin/${name}` : name };
}

const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--no-relative", "-O/dev/null", "--ignore-submodules=none", "--submodule=short"];
type File = { index: number; path: string; change: string; preview: boolean };
type Range = { parent: string | null; head: string; attributes: string };
const diff = (range: Range, flags: string[], path?: string) => [`--attr-source=${range.attributes}`,
  ...(range.parent === null ? ["diff-tree", "--root", "--no-commit-id", "-r"] : ["diff"]), ...diffFlags, ...flags,
  ...(range.parent === null ? [range.head] : [range.parent, range.head]), "--", ...(path === undefined ? [] : [path])];

async function files(git: Git, range: Range, patterns: SensitivePatternSet, offset = 0, path?: string, size: number = LIMIT.files) {
  const records = (await success(git, diff(range, ["--raw", "-z"], path), LIMIT.names)).toString("latin1").split("\0");
  if (records.pop() !== "" || records.length % 2 !== 0) throw new Unavailable();
  const total = records.length / 2;
  if (offset !== 0 && offset >= total) throw new Unavailable("observation-changed");
  const rows: File[] = [], end = Math.min(offset + size, total);
  for (let index = offset; index < end; index++) {
    const [, before, after, change] = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ ([ADMT])$/.exec(records[index * 2]!) ?? [];
    if (!before || !after || !change) throw new Unavailable();
    const name = records[index * 2 + 1]!;
    if (name.length > 240 || !simplePath.test(name) || name.split("/").some(p => p === "." || p === "..")
      || !screenLabel(name, patterns) || findSensitiveMatch("path", name, patterns)
      || name.split("/").some(part => findSensitiveMatch("filename", part, patterns))) continue;
    rows.push({ index, path: name, change, preview: [before, after].every(m => ["000000", "100644", "100755"].includes(m)) });
  }
  return { rows, incomplete: rows.length !== end - offset, next: end < total ? end : null };
}

async function readPatch(git: Git, range: Range, selected: File, patterns: SensitivePatternSet, offset: number, rawText: boolean): Promise<PatchPage> {
  if (!selected.preview) return { state: "unsupported" };
  try {
    // Literal pathspecs also match descendants. Refuse mixed identity when a
    // file was replaced by a directory or vice versa.
    const exact = await files(git, range, patterns, 0, selected.path);
    if (exact.incomplete || exact.next !== null || exact.rows.length !== 1 || exact.rows[0]?.path !== selected.path) return { state: "unsupported" };
    const args = diff(range, ["--no-indent-heuristic", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/",
      "--line-prefix=", "--output-indicator-new=+", "--output-indicator-old=-", "--output-indicator-context= ", "--patch"], selected.path);
    let page;
    if (rawText) {
      const pager = rawGitPatchPager(offset);
      if ((await git(args, pager.write)).code !== 0) throw new Unavailable();
      page = pager.finish();
    } else page = projectGitPatch(await success(git, args, LIMIT.patch), patterns, offset);
    if (!page || (offset !== 0 && page.state !== "available" && page.state !== "invalid-text")) throw new Unavailable("observation-changed");
    return page;
  } catch (error) {
    if (error instanceof Unavailable && error.reason === "limit") return { state: "limited" };
    throw error;
  }
}

type Commit = { oid: string; id: string; author: string | null; date: string | null; subject: string | null;
  files: number | null; added: number | null; deleted: number | null; binary: number | null };
function screenedProse(bytes: string, patterns: SensitivePatternSet) {
  try {
    const text = decode(Buffer.from(bytes, "latin1")), screened = screenDashboardTicketProse(text, patterns);
    return screened.state === "available" && !privateGitText(text, patterns) ? screened.preview : null;
  } catch { return null; }
}

async function logPage(git: Git, tips: { base: string; head: string }, patterns: SensitivePatternSet,
  skip: number, count: number, oldest: boolean, path?: string): Promise<{ commits: Commit[]; visited: number; limited: boolean }> {
  if (!count) return { commits: [], visited: 0, limited: false };
  const args = [`--attr-source=${tips.head}`, "log", "--topo-order", "--no-notes", "--no-show-signature", "--no-decorate",
    "--encoding=UTF-8", "--format=%x00%H%x00%aI%x00%an%x00%s", "-z", `--skip=${skip}`, `--max-count=${count}`, ...(oldest ? ["--reverse"] : []),
    ...(path === undefined ? [] : ["--full-history"])];
  const scope = [`${tips.base}..${tips.head}`, "--", ...(path === undefined ? [] : [path])];
  let limited = false, bytes;
  try { bytes = await success(git, [...args, ...diffFlags, "--diff-merges=first-parent", "--root", "--numstat", ...scope], LIMIT.log); }
  catch (error) {
    if (path !== undefined || !(error instanceof Unavailable) || error.reason !== "limit") throw error;
    limited = true;
    bytes = await success(git, [...args, "--no-patch", ...scope], LIMIT.log);
  }
  const records = bytes.toString("latin1").split("\0");
  if (records.pop() !== "") throw new Unavailable();
  const commits: Commit[] = [];
  let cursor = 0, visited = 0;
  while (cursor < records.length) {
    const [separator, oid, date, author, subject] = records.slice(cursor, cursor + 5);
    if (separator !== "" || !oid || !OID.test(oid) || date === undefined || author === undefined || subject === undefined || ++visited > count) throw new Unavailable();
    cursor += 5;
    let totalFiles = 0, added = 0, deleted = 0, binary = 0, match = false;
    while (cursor < records.length && records[cursor] !== "") {
      const stat = /^\n?(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(records[cursor++]!);
      if (!stat || (stat[1] === "-") !== (stat[2] === "-")) throw new Unavailable();
      totalFiles++;
      if (stat[3] === path) match = true;
      if (stat[1] === "-") binary++;
      else { added += Number(stat[1]); deleted += Number(stat[2]); }
    }
    if (!Number.isSafeInteger(added) || !Number.isSafeInteger(deleted)) throw new Unavailable();
    if (path === undefined || match) commits.push({ oid, id: oid.slice(0, 12), subject: screenedProse(subject, patterns),
      author: screenedProse(author, patterns), date: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(date)
        && Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : null,
      files: limited ? null : totalFiles, added: limited ? null : added, deleted: limited ? null : deleted, binary: limited ? null : binary });
  }
  return { commits, visited, limited };
}

async function selectedRange(git: Git, tips: { base: string; head: string }, oid: string): Promise<Range> {
  // An OID is only a selector; verify exact type and membership in base..head
  // before traversing its tree. Never invoke Git on arbitrary caller revisions.
  if (!OID.test(oid) || oid.length !== tips.head.length) throw new Unavailable("observation-changed");
  const kind = await git(["cat-file", "-t", oid]);
  if (kind.code !== 0 || line(kind.bytes) !== "commit" || (await git(["merge-base", "--is-ancestor", oid, tips.head])).code !== 0
    || (await git(["merge-base", "--is-ancestor", oid, tips.base])).code !== 1) throw new Unavailable("observation-changed");
  const [commit, ...parents] = line(await success(git, ["rev-list", "--parents", "-1", oid, "--"])).split(" ");
  if (commit !== oid || !parents.every(parent => OID.test(parent))) throw new Unavailable();
  return { parent: parents[0] ?? null, head: oid, attributes: tips.head };
}

export function branchDetailsReader(options: {
  repositories?: typeof loadDashboardRepositoryEntries;
  ticket?: typeof readDashboardTicket;
  ticketIdentity?: typeof readDashboardTicketIdentity;
  patterns?: () => SensitivePatternSet;
} = {}) {
  const repositories = options.repositories ?? loadDashboardRepositoryEntries;
  const ticket = options.ticket ?? readDashboardTicket, identity = options.ticketIdentity ?? readDashboardTicketIdentity;
  const patternsFor = options.patterns ?? (() => loadSensitivePatterns(undefined, readDashboardConfig));
  const key = randomBytes(32); // per-listener, stateless continuation identities
  return async ({ project, branch, ticket: id, read }: Selection, current: () => boolean, projection: "screened" | "authorized-raw" = "screened") => {
    const deadline = performance.now() + LIMIT.ms, startedAt = new Date().toISOString();
    const capture = () => ({ startedAt, endedAt: new Date().toISOString() });
    const scope = () => {
      try {
        const entries = repositories(), entry = Object.hasOwn(entries, project) ? entries[project] : undefined;
        const catalogue = readDashboardProjects(() => entries), root = entry?.path;
        if (!root || !isAbsolute(root) || resolve(root) !== root || realpathSync(root) !== root
          || catalogue.state === "unavailable" || !catalogue.data.some(p => p.key === project)
          || Object.entries(entries).some(([key, row]) => {
            if (key === project) return false;
            try { return realpathSync(row.path) === root; } catch { return false; }
          })) throw new Error();
        const gitDir = join(root, ".git");
        try { lstatSync(join(gitDir, "commondir")); throw new Error(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        const stamp = (path: string) => {
          const info = lstatSync(path, { bigint: true });
          if (!info.isDirectory()) throw new Error(); // no .git redirects to another checkout
          return `${info.dev}:${info.ino}`;
        };
        return { root, rootId: stamp(root), gitId: stamp(gitDir), develop: entry.developBranch, main: entry.mainBranch };
      } catch { throw new Unavailable("project-unavailable"); }
    };
    try {
      const repo = scope(), patterns = patternsFor();
      if (!screenDashboardBranchName(branch, patterns)) throw new Unavailable();
      const revision = id === undefined ? null : identity(project, id);
      if (id !== undefined) {
        const detail = revision && ticket(project, id);
        if (!detail || detail.state !== "available" || detail.data.project !== project || detail.data.id !== id
          || !detail.data.branches.items.some(row => row.repo === project && row.branch === branch && row.state === "materialized")
          || identity(project, id) !== revision) throw new Unavailable("ticket-link-unavailable");
      }
      const git = gitRead(repo.root, () => deadline - performance.now(), current);
      const completeHistory = async () => {
        if (line(await success(git, ["rev-parse", "--is-shallow-repository"])) !== "false") throw new Unavailable("history-incomplete");
      };
      await completeHistory();
      const tips = await readTips(git, branch, repo.develop, repo.main, patterns);
      const merge = await git(["merge-base", "--all", tips.base, tips.head]);
      if (merge.code === 1) throw new Unavailable("no-common-base");
      if (merge.code !== 0) throw new Unavailable("history-incomplete");
      const ancestors = line(merge.bytes).split("\n");
      if (!ancestors.every(oid => OID.test(oid))) throw new Unavailable();
      if (ancestors.length !== 1) throw new Unavailable("ambiguous-base");
      const ancestor = ancestors[0]!;
      const net = { parent: ancestor, head: tips.head, attributes: tips.head };
      const policy = (set: SensitivePatternSet) => JSON.stringify(set.patterns.map(p => [p.inputClass, p.regex.source, p.regex.flags]));
      const initialPolicy = policy(patterns);
      const observation = createHmac("sha256", key).update(JSON.stringify([project, branch, id, revision, repo, tips, ancestor, initialPolicy])).digest("hex");
      if (read && observation !== read.observation) throw new Unavailable("observation-changed");
      const recheck = async () => {
        try {
          await completeHistory();
          if (JSON.stringify(await readTips(git, branch, repo.develop, repo.main, patterns)) !== JSON.stringify(tips)
            || JSON.stringify(scope()) !== JSON.stringify(repo) || policy(patternsFor()) !== initialPolicy
            || (id !== undefined && identity(project, id) !== revision) || !current() || performance.now() >= deadline) throw new Error();
        } catch { throw new Unavailable("observation-changed"); }
      };
      if (read && read.view !== "commits") {
        const commit = "commit" in read ? read.commit ?? null : null;
        const range = commit ? await selectedRange(git, tips, commit) : net;
        const identity = { observation, offset: read.offset, commit };
        if (read.view === "files") {
          const page = await files(git, range, patterns, read.offset);
          await recheck();
          return { state: "files" as const, ...identity, page };
        }
        const selected = (await files(git, range, patterns, read.file, undefined, 1)).rows[0];
        if (!selected || selected.index !== read.file) throw new Unavailable("observation-changed");
        if (read.view === "patch") {
          const rawText = projection === "authorized-raw";
          const patch = await readPatch(git, range, selected, patterns, read.offset, rawText);
          await recheck();
          return { state: "patch" as const, ...identity, file: read.file, ...(rawText && { rawText }), patch };
        }
        const page = await logPage(git, tips, patterns, read.offset, LIMIT.commits, false, selected.path);
        await recheck();
        return { state: "touches" as const, ...identity, file: read.file, commits: page.commits,
          next: page.visited === LIMIT.commits ? read.offset + page.visited : null };
      }
      const span = `${tips.base}...${tips.head}`;
      const counts = /^([0-9]+)\t([0-9]+)$/.exec(line(await success(git, ["rev-list", "--left-right", "--count", span])));
      const behind = Number(counts?.[1]), ahead = Number(counts?.[2]);
      if (!Number.isSafeInteger(behind) || !Number.isSafeInteger(ahead)) throw new Unavailable();
      const offset = read?.offset ?? 0;
      if (offset > 0 && offset >= ahead) throw new Unavailable("observation-changed");
      const perPage = Math.min(ahead - offset, LIMIT.commits);
      const { commits, limited, visited } = await logPage(git, tips, patterns, ahead - offset - perPage, perPage, true);
      if (visited !== perPage) throw new Unavailable("history-incomplete");
      const commitsNext = offset + perPage < ahead ? offset + perPage : null;
      const commitsIncomplete = limited || commits.some(row => row.subject === null);
      if (read) {
        await recheck();
        return { state: "commits" as const, observation, offset, commits, next: commitsNext, incomplete: commitsIncomplete };
      }
      let fileList;
      try { fileList = await files(git, net, patterns); }
      catch (error) {
        if (!(error instanceof Unavailable) || error.reason !== "limit") throw error;
        fileList = { rows: [], incomplete: true, next: null };
      }
      await recheck();
      return { state: fileList.incomplete || commitsIncomplete ? "partial" as const : "complete" as const, capture: capture(), observation,
        data: { project, branch, head: tips.head.slice(0, 12), base: tips.name, baseSource: tips.source, baseId: tips.base.slice(0, 12),
          ancestor: ancestor.slice(0, 12), ahead, behind, commits, commitsIncomplete, commitsNext,
          files: fileList.rows, filesIncomplete: fileList.incomplete, filesNext: fileList.next } };
    } catch (error) {
      return { state: "unavailable" as const, capture: capture(), reason: error instanceof Unavailable ? error.reason : "read-unavailable" as const };
    }
  };
}
