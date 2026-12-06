import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { findSensitiveMatch, isCanonicalTicketId, isDashboardProjectKey, loadDashboardRepositoryEntries,
  loadSensitivePatterns, maskSecrets, readDashboardConfig, readDashboardProjects, readDashboardTicket,
  readDashboardTicketIdentity, screenDashboardTicketProse, screenSessionObjective,
  type SensitivePatternSet } from "@pa-platform/pa-core";

export const PROJECT_BRANCH_ROUTE = "/v2/project-branch";
const LIMIT = { ms: 8_000, files: 40, commits: 20, names: 96 * 1024, log: 32 * 1024, patch: 24 * 1024 } as const;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/u;
const email = /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;
const locator = /\b[a-z][a-z\d+.-]*:\/\/|\bwww\.|(?:^|[\s"'`=(:])(?:[a-z]:[/\\]|~\/|\/\/|\/(?![\s*/]))[\w.%$~\\-]/im;
const opaque = /\b[A-Za-z0-9_-]{32,}\b/;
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
type Patch = { state: "available"; text: string } | { state: "binary" | "limited" | "withheld" | "unsupported" };
type Selection = { project: string; branch: string; ticket?: string; patch?: { observation: string; file: number } };
export function parseBranchSelection(query: string | undefined): Selection | null {
  const p = new URLSearchParams(query);
  if (p.toString() !== query) return null;
  const keys = [...p.keys()], project = p.get("project"), branch = p.get("branch"), ticket = p.get("ticket");
  const observation = p.get("observation"), file = p.get("file");
  if (new Set(keys).size !== keys.length || keys.some(key => !["project", "branch", "ticket", "observation", "file"].includes(key))
    || !isDashboardProjectKey(project) || !isDashboardBranchName(branch) || (ticket !== null && !isCanonicalTicketId(ticket))) return null;
  if ((observation !== null || file !== null) && (!observation || !/^[a-f0-9]{64}$/.test(observation) || file === null
    || !/^(?:0|[1-9]\d?)$/.test(file) || Number(file) >= LIMIT.files)) return null;
  return { project, branch, ...(ticket !== null && { ticket }), ...(observation !== null && { patch: { observation, file: Number(file) } }) };
}

function screenLabel(value: string, patterns: SensitivePatternSet) {
  return !findSensitiveMatch("content", value, patterns) && value.split("/").every(part => {
    const checked = screenSessionObjective(part, patterns);
    return checked.state === "available" && checked.preview === part;
  });
}
const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const privateText = (text: string, patterns: SensitivePatternSet, patch = false) => controls.test(text) || email.test(text)
  || locator.test(patch ? text.replace(/^(?:(?:---|\+\+\+) \/dev\/null$|Binary files \/dev\/null and |Binary files b?[^\n]* and \/dev\/null differ$)/gm, "") : text)
  || maskSecrets(text) !== text || Boolean(findSensitiveMatch("content", text, patterns));

/** Fixed local commands only. No inherited Git settings, helpers, network, replacement
 * objects, grafts, text converters, working-tree attributes, or caller-provided options. */
function gitRead(root: string, remaining: () => number, current: () => boolean) {
  return (args: string[], limit = 4096): Promise<{ code: number; bytes: Buffer }> => {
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
      let length = 0, failure: Unavailable | undefined;
      const chunks: Buffer[] = [];
      const stop = (reason?: Reason) => {
        if (failure) return;
        failure = new Unavailable(reason);
        if (child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
      };
      const timer = setInterval(() => { if (!current() || remaining() <= 0) stop(); }, Math.min(50, time));
      child.on("error", () => stop());
      child.stdout.on("data", (chunk: Buffer) => {
        if (failure) return;
        length += chunk.length;
        if (length > limit) stop("limit"); else chunks.push(chunk);
      });
      child.once("close", code => {
        clearInterval(timer);
        if (failure || code === null || !current() || remaining() <= 0) reject(failure ?? new Unavailable());
        else resolve({ code, bytes: Buffer.concat(chunks, length) });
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
  if (!isDashboardBranchName(name) || !screenLabel(name, patterns)) throw new Unavailable();
  const tracking = await exactTip(git, `refs/remotes/origin/${name}`);
  const base = tracking ?? await exactTip(git, `refs/heads/${name}`);
  if (!base) throw new Unavailable("base-missing");
  const source = tracking ? "origin-tracking" as const : "local-fallback" as const;
  return { head, base, source, name: tracking ? `origin/${name}` : name };
}

const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--no-relative", "-O/dev/null", "--ignore-submodules=none", "--submodule=short"];
type File = { index: number; path: string; change: string; preview: boolean };
async function files(git: Git, ancestor: string, head: string, patterns: SensitivePatternSet, path?: string) {
  const records = (await success(git, [`--attr-source=${head}`, ...diff, "--raw", "-z", ancestor, head, "--", ...(path === undefined ? [] : [path])], LIMIT.names)).toString("latin1").split("\0");
  if (records.pop() !== "" || records.length % 2 !== 0) throw new Unavailable();
  const rows: File[] = [];
  for (let i = 0; i < Math.min(records.length, LIMIT.files * 2); i += 2) {
    const [, before, after, change] = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ ([ADMT])$/.exec(records[i]!) ?? [];
    if (!before || !after || !change) throw new Unavailable();
    const name = records[i + 1]!;
    if (name.length > 240 || !simplePath.test(name) || name.split("/").some(p => p === "." || p === "..")
      || !screenLabel(name, patterns) || findSensitiveMatch("path", name, patterns)
      || name.split("/").some(part => findSensitiveMatch("filename", part, patterns))) continue;
    rows.push({ index: i / 2, path: name, change, preview: [before, after].every(m => ["000000", "100644", "100755"].includes(m)) });
  }
  return { rows, incomplete: rows.length !== records.length / 2 };
}

async function readPatch(git: Git, ancestor: string, head: string, selected: File, patterns: SensitivePatternSet): Promise<Patch> {
  if (!selected.preview) return { state: "unsupported" };
  try {
    // A literal path can also select descendants (file/directory replacement).
    // Never return combined text under the identity of just one selected file.
    const exact = await files(git, ancestor, head, patterns, selected.path);
    if (exact.incomplete || exact.rows.length !== 1 || exact.rows[0]?.path !== selected.path) return { state: "unsupported" };
    const raw = await success(git, [`--attr-source=${head}`, ...diff, "--no-indent-heuristic", "--unified=3",
      "--src-prefix=a/", "--dst-prefix=b/", "--line-prefix=", "--output-indicator-new=+", "--output-indicator-old=-",
      "--output-indicator-context= ", "--patch", ancestor, head, "--", selected.path], LIMIT.patch);
    let text: string;
    try { text = decode(raw); } catch { return { state: "withheld" }; }
    if (!text) return { state: "unsupported" };
    if (privateText(text, patterns, true)) return { state: "withheld" };
    if (/^Binary files .* differ$/m.test(text)) return { state: "binary" };
    // Screen marker-free source too, including both sides of each hunk. No prefix
    // is returned for overflow, invalid encoding or a match anywhere in the patch.
    const old: string[] = [], next: string[] = [];
    let hunk = false;
    for (const row of text.split("\n")) {
      if (row.startsWith("@@ ")) {
        if (opaque.test(row.slice(row.lastIndexOf("@@") + 2))) return { state: "withheld" };
        hunk = true; continue;
      }
      if (!hunk || !row || row.startsWith("\\ ")) continue;
      const marker = row[0], payload = row.slice(1);
      if (marker === "-" || marker === " ") old.push(payload);
      if (marker === "+" || marker === " ") next.push(payload);
    }
    if ([old, next].some(rows => { const side = rows.join("\n"); return privateText(side, patterns) || opaque.test(side); })) return { state: "withheld" };
    return { state: "available", text };
  } catch (error) {
    if (error instanceof Unavailable && error.reason === "limit") return { state: "limited" };
    throw error;
  }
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
  const key = randomBytes(32); // per-listener, stateless, non-transferable file selectors
  return async ({ project, branch, ticket: id, patch }: Selection, current: () => boolean) => {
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
      if (!isDashboardBranchName(branch) || !screenLabel(branch, patterns)) throw new Unavailable();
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
      let fileList;
      try { fileList = await files(git, ancestor, tips.head, patterns); }
      catch (error) {
        if (!(error instanceof Unavailable) || error.reason !== "limit") throw error;
        fileList = { rows: [], incomplete: true };
      }
      const policy = () => JSON.stringify(patternsFor().patterns.map(p => [p.inputClass, p.regex.source, p.regex.flags]));
      const initialPolicy = JSON.stringify(patterns.patterns.map(p => [p.inputClass, p.regex.source, p.regex.flags]));
      const observation = createHmac("sha256", key).update(JSON.stringify([project, branch, id, revision, repo, tips, ancestor, fileList, initialPolicy])).digest("hex");
      const recheck = async () => {
        try {
          await completeHistory();
          if (JSON.stringify(await readTips(git, branch, repo.develop, repo.main, patterns)) !== JSON.stringify(tips)
            || JSON.stringify(scope()) !== JSON.stringify(repo) || policy() !== initialPolicy
            || (id !== undefined && identity(project, id) !== revision) || !current() || performance.now() >= deadline) throw new Error();
        } catch { throw new Unavailable("observation-changed"); }
      };
      if (patch) {
        const selected = fileList.rows.find(row => row.index === patch.file);
        if (observation !== patch.observation || !selected) throw new Unavailable("observation-changed");
        const result = await readPatch(git, ancestor, tips.head, selected, patterns);
        await recheck();
        return { state: "patch" as const, observation, file: patch.file, patch: result };
      }
      const span = `${tips.base}...${tips.head}`, range = `${tips.base}..${tips.head}`;
      const counts = /^([0-9]+)\t([0-9]+)$/.exec(line(await success(git, ["rev-list", "--left-right", "--count", span])));
      const behind = Number(counts?.[1]), ahead = Number(counts?.[2]);
      if (!Number.isSafeInteger(behind) || !Number.isSafeInteger(ahead)) throw new Unavailable();
      const commits: { id: string; subject: string | null }[] = [];
      let commitLimit = false;
      try {
        const log = await success(git, ["log", "--no-notes", "--no-show-signature", "--no-decorate", "--no-color", "--no-patch",
          "--encoding=UTF-8", "--format=%H%x00%s", "-z", `--max-count=${LIMIT.commits}`, range, "--"], LIMIT.log);
        const fields = log.toString("latin1").split("\0");
        if (fields.pop() !== "" || fields.length !== Math.min(ahead, LIMIT.commits) * 2) throw new Unavailable();
        for (let i = 0; i < fields.length; i += 2) {
          const oid = fields[i]!;
          if (!OID.test(oid)) throw new Unavailable();
          let subject: string | null = null;
          try {
            const text = decode(Buffer.from(fields[i + 1]!, "latin1"));
            const screened = screenDashboardTicketProse(text, patterns);
            if (screened.state === "available" && !privateText(text, patterns)) subject = screened.preview;
          } catch { /* withhold this subject */ }
          commits.push({ id: oid.slice(0, 12), subject });
        }
      } catch (error) {
        if (!(error instanceof Unavailable) || error.reason !== "limit") throw error;
        commitLimit = true;
      }
      await recheck();
      const commitsIncomplete = commitLimit || ahead > commits.length || commits.some(row => row.subject === null);
      return { state: fileList.incomplete || commitsIncomplete ? "partial" as const : "complete" as const, capture: capture(), observation,
        data: { project, branch, head: tips.head.slice(0, 12), base: tips.name, baseSource: tips.source, baseId: tips.base.slice(0, 12),
          ancestor: ancestor.slice(0, 12), ahead, behind, commits, commitsIncomplete, files: fileList.rows, filesIncomplete: fileList.incomplete } };
    } catch (error) {
      return { state: "unavailable" as const, capture: capture(), reason: error instanceof Unavailable ? error.reason : "read-unavailable" as const };
    }
  };
}
