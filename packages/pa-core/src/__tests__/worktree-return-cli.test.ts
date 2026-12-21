// PAP-433 P1 repair (review d-55f592 item 5): safe CLI failures at the
// `worktree-return preview` boundary (docs/cli-message-standard.md C1-C3, §8).
// Every failure is one headline plus exactly one Condition, Source, Reason,
// Correction and Resume Action on stderr, exit 1, no stdout, <= 2000 JS
// characters, built only from fixed text and validated tokens. Success keeps
// JSON or text on stdout. Synthetic hosts only: no pool, Git or state is read.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runWorktreeReturnCommand, type WorktreeReturnPreviewHost } from "../cli/commands/worktree-return.js";
import { MAX_BLOCKER_CHARS, renderBlocker, type Blocker } from "../worktree-return/diagnostics.js";
import { createTreehousePoolFixture, fixtureObserver } from "./treehouse-pool-fixture.js";
import { PoolObservationError, type PoolObservationProblem } from "../worktree-return/preview.js";
import { readGeneratedPathManifest, readWorktreeBindings, worktreeReturnStateDir, WorktreeReturnStateError, type WorktreeReturnStateProblem } from "../worktree-return/state.js";

const SECRET = "ghp_SyntheticSecretValue0123456789abcdef";
const HOSTILE = `boom ${SECRET}\n\u001b[31mred\u001b[0m second line\r\n${"x".repeat(5000)}`;
const LABELS = ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"] as const;

/** Checklist §8 blocker assertions on one rendered failure. */
function assertBlocker(result: { code: number; out: string[]; err: string[] }, headline: RegExp | string): string {
  assert.equal(result.code, 1);
  assert.deepEqual(result.out, [], "nothing on stdout");
  const text = result.err.join("\n");
  assert.ok(text.length <= MAX_BLOCKER_CHARS, `length ${text.length}`);
  if (typeof headline === "string") assert.equal(result.err[0], headline); else assert.match(result.err[0]!, headline);
  for (const label of LABELS) assert.equal(result.err.filter(line => line.startsWith(label)).length, 1, `exactly one ${label}`);
  assert.equal(result.err.filter(line => /^\s+(?:\d\. )?\S/.test(line) && !/^\s+(?:Impact|Prerequisite):/.test(line)).length >= 1, true);
  const impacts = result.err.filter(line => /^\s+Impact: (none|read-only|state-changing|destructive|unknown)\. Actor: .+\. New approval: .+\.$/.test(line));
  const prerequisites = result.err.filter(line => /^\s+Prerequisite: \S/.test(line));
  assert.ok(impacts.length >= 1 && impacts.length <= 3 && impacts.length === prerequisites.length, "1-3 actions, each with impact, actor, approval and prerequisite");
  assert.equal(/[\0-\x09\x0b-\x1f\x7f-\x9f]/.test(text), false, "no control characters");
  for (const forbidden of [SECRET, "second line", "xxxxxxxxxx", "adopt", "lease-", "Error:", "at Object."]) assert.equal(text.includes(forbidden), false, `no ${forbidden}`);
  return text;
}

describe("PAP-433 P1 repair: worktree-return CLI failures", () => {
  let pool: ReturnType<typeof createTreehousePoolFixture>;
  before(() => { pool = createTreehousePoolFixture(); });
  after(() => pool?.cleanup());
  let dataDir: string;
  before(() => { dataDir = mkdtempSync(join(tmpdir(), "pa-worktree-cli-")); mkdirSync(worktreeReturnStateDir(dataDir), { recursive: true }); });
  after(() => rmSync(dataDir, { recursive: true, force: true }));

  const host = (options: { resolve?: () => never; input?: () => never; } = {}): WorktreeReturnPreviewHost => ({
    resolveRepository: () => { if (options.resolve) options.resolve(); return { repoKey: "fixture", repoRoot: pool.repo, targetBranch: "develop" }; },
    input: repo => {
      if (options.input) options.input();
      return { ...repo, selection: fixtureObserver(pool, []).install(), bindings: [], manifest: [], ticketStatus: () => undefined, registry: () => ({ kind: "clear", owners: [] }) };
    },
  });
  const run = async (argv: string[], h = host(), binaryName = "cpa") => {
    const out: string[] = [], err: string[] = [];
    const code = await runWorktreeReturnCommand(argv, { stdout: line => out.push(line), stderr: line => err.push(line) }, binaryName, h);
    return { code, out, err };
  };

  it("success keeps stdout JSON or plain text with nothing on stderr and no color", async () => {
    const json = await run(["preview", "--json"]);
    assert.deepEqual([json.code, json.err], [0, []]);
    assert.equal(JSON.parse(json.out.join("\n")).schema, "pa-worktree-return-preview/v1");
    const human = await run(["preview"]);
    assert.deepEqual([human.code, human.err], [0, []]);
    assert.deepEqual(human.out, ["Worktree return preview for fixture (read-only; target develop; no return was requested)", "", "No leased slots.", "",
      "Verdicts: ready 0 · generated-to-move 0 · in-use 0 · wait 0 · needs-review 0", "Returned 0 (verified) · Available now 0"]);
    assert.equal(/\u001b\[/.test(human.out.join("\n")), false);
  });

  it("invalid argv: unknown subcommand, unsupported, hostile and oversized options, missing and repeated values", async (t) => {
    const usage = "Worktree return preview did not run: the command line was not understood.";
    const cases: Array<[string[], string]> = [
      [["preview", "--bogus"], "Reason: Option --bogus is not supported."],
      [["preview", "--repo"], "Reason: --repo requires a value."],
      [["preview", "--repo", "--json"], "Reason: --repo requires a value."],
      [["preview", "--repo", "a", "--repo", "b"], "Reason: --repo was given more than once."],
      [["preview", `--x\u001b[2J${SECRET}\nsecond line`], "Reason: An argument is not supported."],
      [["preview", "x".repeat(5000)], "Reason: An argument is not supported."],
      [["bogus"], "Reason: Subcommand bogus is not supported; the only subcommand is preview."],
      [[`${SECRET}\nsecond line`], "Reason: The subcommand is not supported; the only subcommand is preview."],
    ];
    for (const [argv, reason] of cases) {
      const result = await run(argv);
      assertBlocker(result, usage);
      assert.ok(result.err.includes(reason), `${JSON.stringify(argv).slice(0, 60)} -> ${result.err.join(" | ")}`);
      assert.ok(result.err.includes("  Show the supported usage with cpa worktree-return --help."));
    }
    t.diagnostic(`after (unsupported option):\n${(await run(["preview", "--bogus"])).err.join("\n")}`);
    assert.ok((await run(["preview", "--bogus"], host(), "ppa")).err.includes("  Show the supported usage with ppa worktree-return --help."));
    assert.ok((await run(["preview", "--bogus"], host(), "evil\nname")).err.includes("  Show the supported usage with pa worktree-return --help."));
  });

  it("repository lookup failures never forward the exception text", async (t) => {
    const fail = () => { throw new Error(HOSTILE); };
    const result = await run(["preview", "--repo", "other"], host({ resolve: fail }));
    assertBlocker(result, "Worktree return preview did not run: the repository could not be identified.");
    assert.ok(result.err.includes("Reason: --repo other does not name exactly one registered repository."));
    assert.ok(result.err.includes("  List registered repositories with cpa repos list."));
    const hostileRepo = await run(["preview", "--repo", `${SECRET}\nline`], host({ resolve: fail }));
    assertBlocker(hostileRepo, "Worktree return preview did not run: the repository could not be identified.");
    assert.ok(hostileRepo.err.includes("Reason: The --repo value does not name exactly one registered repository."));
    const cwd = await run(["preview"], host({ resolve: fail }));
    assert.ok(cwd.err.includes("Reason: The current directory is not a registered repository or one of its linked worktrees, and --repo was not given."));
    t.diagnostic(`after (repository):\n${result.err.join("\n")}`);
  });

  it("each state problem has its own safe reason, from real files at the CLI boundary", async (t) => {
    const stateDir = worktreeReturnStateDir(dataDir);
    const realHost = (): WorktreeReturnPreviewHost => ({
      resolveRepository: () => ({ repoKey: "fixture", repoRoot: pool.repo, targetBranch: "develop" }),
      input: repo => ({ ...repo, bindings: readWorktreeBindings(dataDir), manifest: readGeneratedPathManifest(repo.repoKey, dataDir), selection: fixtureObserver(pool, []).install(), ticketStatus: () => undefined, registry: () => ({ kind: "clear", owners: [] }) }),
    });
    const headline = "Worktree return preview for fixture did not complete: worktree-return state could not be read. No return was requested.";
    writeFileSync(join(stateDir, "bindings.jsonl"), `{"schema":"pa-worktree-binding/v1","token":"${SECRET}"}\n${HOSTILE}\n`);
    const malformed = await run(["preview"], realHost());
    assertBlocker(malformed, headline);
    assert.ok(malformed.err.includes("Reason: bindings.jsonl line 1 is not in the expected format. Without it the preview cannot tell which ticket each lease belongs to, so it reports no slot rather than guess."));
    t.diagnostic(`after (malformed state):\n${malformed.err.join("\n")}`);
    rmSync(join(stateDir, "bindings.jsonl"));
    writeFileSync(join(stateDir, "policy.json"), JSON.stringify({ repos: { fixture: { manifest: ["../escape/**"] } } }));
    assert.ok((await run(["preview"], realHost())).err.includes("Reason: policy.json is not in the expected format. Without it the preview cannot tell which ignored paths are generated data, so it reports no slot rather than guess."));
    rmSync(join(stateDir, "policy.json"));
    const reasons: Record<WorktreeReturnStateProblem, string> = {
      malformed: "Reason: bindings.jsonl line 7 is not in the expected format.",
      unreadable: "Reason: bindings.jsonl exists but could not be opened or read.",
      "unsupported-file": "Reason: bindings.jsonl is a symlink, FIFO, directory or other non-regular file, so it was not read.",
      "too-large": "Reason: bindings.jsonl is larger than 4 MiB, so it was not read.",
    };
    for (const [problem, reason] of Object.entries(reasons) as Array<[WorktreeReturnStateProblem, string]>) {
      const result = await run(["preview"], host({ input: () => { throw new WorktreeReturnStateError("bindings.jsonl", problem, problem === "malformed" ? 7 : undefined); } }));
      assertBlocker(result, headline);
      assert.ok(result.err.some(line => line.startsWith(reason)), `${problem}: ${result.err.join(" | ")}`);
    }
  });

  it("pool failures, nested, hostile and unknown errors map to one bounded envelope without their text", async (t) => {
    const poolHeadline = "Preview could not establish pool state for fixture. No return was requested.";
    for (const problem of ["LOCK_BUSY", "STATE_CHANGED", "VISIBILITY_UNKNOWN", "POOL_UNVERIFIED", "LOCK_BUDGET", "registry", "repository", "configuration", "environment"] as PoolObservationProblem[]) {
      const result = await run(["preview"], host({ input: () => { throw new PoolObservationError(problem); } }));
      const text = assertBlocker(result, poolHeadline);
      if (problem === "VISIBILITY_UNKNOWN") assert.match(text, /current runtime.*without relying on saved evidence/);
      assert.ok(result.err.includes("Resume Action: Run the preview again only when the pool state can be read. It observes the pool again; nothing is repaired or replayed."));
      assert.equal(/nothing (?:was )?changed/i.test(text), false, "no unproven 'nothing changed' claim");
    }
    t.diagnostic(`after (pool):\n${(await run(["preview"], host({ input: () => { throw new PoolObservationError("LOCK_BUSY"); } }))).err.join("\n")}`);
    const unknownHeadline = "Worktree return preview for fixture did not complete: the cause was not identified. No return was requested.";
    const nested = new Error(HOSTILE, { cause: new AggregateError([new Error(SECRET)], `Condition: nested. Source: x. Reason: ${SECRET}. Correction: run adopt. Resume Action: retry.`) });
    const hostile = new Proxy({}, { get() { throw new Error(SECRET); }, getPrototypeOf() { throw new Error(SECRET); } });
    for (const thrown of [new Error(HOSTILE), nested, HOSTILE, hostile, undefined, Object.assign(new Error(SECRET), { code: "EACCES", stderr: SECRET })]) {
      const result = await run(["preview"], host({ input: () => { throw thrown; } }));
      assertBlocker(result, unknownHeadline);
    }
  });

  it("the renderer enforces the 2,000 character bound exactly and rejects control characters", async () => {
    const action = { action: "Inspect.", impact: "read-only" as const, actor: "operator", approval: "not required", prerequisite: "none" };
    const base: Blocker = { headline: "Headline.", condition: "c", source: "s", reason: "", correction: [action], resumeAction: "r" };
    const fixed = renderBlocker(base).join("\n").length;
    assert.equal(renderBlocker({ ...base, reason: "r".repeat(MAX_BLOCKER_CHARS - fixed) }).join("\n").length, MAX_BLOCKER_CHARS);
    assert.throws(() => renderBlocker({ ...base, reason: "r".repeat(MAX_BLOCKER_CHARS - fixed + 1) }));
    assert.throws(() => renderBlocker({ ...base, reason: "line\u001b[0m" }));
    assert.throws(() => renderBlocker({ ...base, correction: [action, action, action, action] as unknown as Blocker["correction"] }));
  });
});
