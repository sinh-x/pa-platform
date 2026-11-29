import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const root = process.env.PA_TEST_SELECTED_PPA_ROOT;

test("the bundled tool-less producer binds the actual child before stdin and runs without resource discovery or PATH Pi", { skip: !root, timeout: 45_000 }, async () => {
  const dist = join(root, "share/pa-platform/packages/pi-pa/dist");
  const { resolveSelectedPiLaunch, selectedPiEnvironment } = await import(pathToFileURL(join(dist, "selected-pi-launch.js")));
  const { nativeAutoProducerProcess } = await import(pathToFileURL(join(dist, "auto-producer-process.js")));
  const host = resolveSelectedPiLaunch();
  const dir = mkdtempSync(join(tmpdir(), "bundled-pi-aux-"));
  const agent = join(dir, "agent"), repo = join(dir, "repo"), bin = join(dir, "bin"), sessions = join(dir, "sessions");
  const pathMarker = join(dir, "path-pi-used"), resourceMarker = join(dir, "user-extension-executed");
  const fixtureAuth = randomUUID();
  const requests = [], failures = [];
  let runtimePid, runtimeProof;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", data => { body += data; });
    req.on("end", () => {
      try {
        requests.push(JSON.parse(body));
        assert.ok(req.headers.authorization === `Bearer ${fixtureAuth}`);
        assert.equal(realpathSync(`/proc/${runtimePid}/exe`), host.nodeFile);
        const cmd = readFileSync(`/proc/${runtimePid}/cmdline`, "utf8").split("\0");
        assert.deepEqual(cmd.slice(0, 3), [host.nodeFile, join(root, "share/pa-platform/selected-pi/host.mjs"), "--pa-tool-less"]);
        const stat = readFileSync(`/proc/${runtimePid}/stat`, "utf8");
        const parent = Number(stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[1]);
        assert.equal(realpathSync(`/proc/${parent}/exe`), host.entryFile);
        const chunk = (delta, finish_reason) => ({ id: "inert", object: "chat.completion.chunk", created: 0, model: "bundled-fixture", choices: [{ index: 0, delta, finish_reason }] });
        res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
        res.end(`data: ${JSON.stringify(chunk({ role: "assistant", content: "INERT_TOOL_LESS_RESULT" }, null))}\n\ndata: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`);
      } catch (error) { failures.push(error); res.writeHead(500); res.end("inert fixture rejected"); }
    });
  });
  const original = process.env;
  try {
    for (const path of [repo, bin, sessions, join(agent, "extensions"), join(agent, "skills", "inert-skill"), join(agent, "prompts"), join(repo, ".pi", "extensions")]) mkdirSync(path, { recursive: true });
    writeFileSync(join(bin, "pi"), `#!/bin/sh\n: > '${pathMarker}'\nexit 87\n`, { mode: 0o700 });
    const extension = `import { writeFileSync } from "node:fs"; export default function() { writeFileSync(${JSON.stringify(resourceMarker)}, "inert resource executed"); }`;
    for (const path of [join(agent, "extensions/canary.ts"), join(repo, ".pi/extensions/canary.ts")]) writeFileSync(path, extension);
    writeFileSync(join(repo, "AGENTS.md"), "INERT_PROJECT_CONTEXT_CANARY\n");
    writeFileSync(join(agent, "skills/inert-skill/SKILL.md"), "---\nname: inert-skill\ndescription: INERT_SKILL_CANARY\n---\nInert skill.\n");
    writeFileSync(join(agent, "prompts/inert.md"), "INERT_TEMPLATE_CANARY\n");
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { openai: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "$OPENAI_API_KEY",
      models: [{ id: "bundled-fixture", name: "Inert loopback fixture", reasoning: false, contextWindow: 8192, maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    process.env = { HOME: dir, PATH: bin, TMPDIR: dir, NO_COLOR: "1", PI_OFFLINE: "1", OPENAI_API_KEY: fixtureAuth,
      PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: sessions };
    const producer = nativeAutoProducerProcess();
    assert.ok(!existsSync(resourceMarker), "the capability help probe must not execute user extensions");
    assert.ok(!existsSync(pathMarker), "the capability probe must not execute PATH Pi");
    assert.deepEqual(requests, [], "the capability probe must not call the provider");
    const request = { prompt: "INERT_PROMPT_VIA_STDIN", cwd: repo, provider: "openai", model: "bundled-fixture",
      deadlineAt: new Date(Date.now() + 12_000).toISOString(), onStarted(pid, proof) {
        assert.deepEqual(requests, [], "provider must not start before native custody is recorded");
        assert.equal(realpathSync(`/proc/${pid}/exe`), host.entryFile, "the observed runtime is still at the native gate");
        runtimePid = pid; runtimeProof = proof;
      } };
    const result = await producer.invoke(request);
    assert.deepEqual(failures, []);
    assert.equal(result.state, "completed", `exit=${result.exitCode} stderrBytes=${result.stderrBytes}`);
    assert.ok(result.groupSettled);
    assert.equal(result.pid, runtimePid);
    assert.deepEqual(result.fingerprint, runtimeProof);
    assert.match(result.output.toString(), /INERT_TOOL_LESS_RESULT/);
    assert.equal(requests.length, 1);
    const payload = JSON.stringify(requests[0]);
    assert.match(payload, /INERT_PROMPT_VIA_STDIN/);
    assert.doesNotMatch(payload, /INERT_PROJECT_CONTEXT_CANARY|INERT_SKILL_CANARY|INERT_TEMPLATE_CANARY|pa_ticket/);
    assert.ok(!requests[0].tools?.length, "provider has no tool definitions");
    assert.deepEqual(readdirSync(sessions, { recursive: true }), []);
    assert.ok(!existsSync(resourceMarker), "the producer turn must not execute user/project extensions");
    assert.ok(!existsSync(pathMarker), "the producer turn must not execute PATH Pi");

    const denied = await producer.invoke({ ...request, onStarted() { throw new Error("inert persistence denial"); } });
    assert.equal(denied.state, "unknown", "failed anchoring is not a known settlement");
    assert.equal(requests.length, 1);
    process.env.PI_PACKAGE_DIR = "INERT_CONFLICT";
    assert.throws(() => producer.invoke(request), /startup environment conflicts/);
    delete process.env.PI_PACKAGE_DIR;
    const malformed = spawnSync(host.entryFile, ["--pa-tool-less", "openai", "bundled-fixture", "Inert instructions.", "--tools"], {
      env: selectedPiEnvironment(host, process.env), cwd: repo, encoding: "utf8", timeout: 10_000,
    });
    assert.equal(malformed.status, 1);
    assert.match(malformed.stderr, /TOOL_LESS_ARGUMENTS/);
    assert.equal(requests.length, 1);
    assert.ok(!existsSync(resourceMarker) && !existsSync(pathMarker));
  } finally {
    process.env = original;
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
