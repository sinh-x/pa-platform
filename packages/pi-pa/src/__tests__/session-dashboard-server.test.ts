import assert from "node:assert/strict";
import { request } from "node:http";
import { connect } from "node:net";
import type { Server } from "node:http";
import test from "node:test";
import { captureSessions, type SessionSnapshot } from "../session-capture.js";
import { DASHBOARD_LIMITS, parseDashboardQuery, startSessionDashboard } from "../session-dashboard-server.js";
import type { InventoryHost } from "../session-inventory.js";
import type { HerdrSource } from "../session-herdr-source.js";
import { PROJECT_HTML, PROJECT_SCRIPT, PROJECT_CSS } from "../project-dashboard-page.js";
import { screenSessionObjective } from "@pa-platform/pa-core";
import { DISPLAY_MARKUP, dashboardFixturePatterns } from "./fixtures/dashboard-display.js";

const fp = { pid: 42, startTimeTicks: "123", bootId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" };
function fixture(): InventoryHost {
  return { clock: () => 0, candidates: () => ({ complete: true, candidates: [{ deploymentId: "d-000001", team: "rogue-one", mode: "rogue-one", ticket: "PAP-286", repositoryRoot: "/private/repo", startedAt: null, registryStatus: "success", candidatePid: 42 }] }),
    repositories: () => ({ project: { path: "/private/repo" } }), anchor: () => fp,
    process: pid => ({ kind: "present", fingerprint: { ...fp, pid }, parentPid: 0, state: "S", jobControl: { group: 42, session: 42, tty: 1, foregroundGroup: 42 } }) };
}
const herdr: HerdrSource = { roster: async () => ({ endpoints: [], complete: true, reasons: [] }), snapshot: async () => [], foreground: async () => [] };
function port(server: Server): number { const address = server.address(); assert.ok(address && typeof address !== "string"); assert.equal(address.address, "127.0.0.1"); return address.port; }
function get(server: Server, path = "/v1/sessions", headers: Record<string, string> = {}, method = "GET") {
  return new Promise<{ status: number; body: string; headers: import("node:http").IncomingHttpHeaders }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: port(server), path, method, headers: { "X-PPA-Sessions": "1", ...headers }, agent: false }, res => {
      let body = ""; res.setEncoding("utf8"); res.on("data", chunk => { body += chunk; }); res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    }); req.on("error", reject); req.end();
  });
}
async function close(server: Server) { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

test("query filters reuse exact CLI validation with no unknown or duplicate options", () => {
  assert.deepEqual(parseDashboardQuery("ticket=PAP-286&repo=project&deployment=d-000001&all=true"), { all: true, ticket: "PAP-286", repo: "project", deployment: "d-000001" });
  for (const query of ["all=1", "json=true", "repo=/private", "ticket=PAP-286&ticket=PAP-287", "repo=project&repo=project", "ticket=invalid", "deployment=../private", "repo=%0A", "all=false&all=true"]) assert.equal(parseDashboardQuery(query), null, query);
});
test("HTTP and CLI capture are factually identical, fresh, minimized and exact-filtered", async () => {
  const host = fixture(); let reads = 0;
  const capture: typeof captureSessions = async filters => { reads++; return captureSessions(filters, host, herdr); };
  const server = await startSessionDashboard({ port: 0, capture });
  try {
    const result = await get(server, "/v1/sessions?ticket=PAP-286&repo=project");
    assert.equal(result.status, 200); assert.deepEqual(JSON.parse(result.body), await captureSessions({ ticket: "PAP-286", repo: "project", all: false }, host, herdr));
    assert.equal(result.headers["cache-control"], "no-store"); assert.equal(result.headers["x-frame-options"], "DENY"); assert.match(result.headers["content-security-policy"]!, /frame-ancestors 'none'/);
    for (const forbidden of ["/private", fp.bootId, "startTimeTicks", "objective", "environment"]) assert.ok(!result.body.includes(forbidden));
    assert.equal(JSON.parse((await get(server, "/v1/sessions?ticket=PAP-287")).body).rows.length, 0);
    host.candidates = () => ({ complete: true, candidates: [] });
    assert.equal(JSON.parse((await get(server)).body).rows.length, 0); assert.equal(reads, 3);
    assert.equal((await get(server, "/projects")).body, PROJECT_HTML); assert.equal(reads, 3);
  } finally { await close(server); }
});
test("dashboard envelope adds only screened metadata for captured IDs; inventory v1 remains unchanged", async () => {
  const snapshot = await captureSessions({}, fixture(), herdr); let metadataReads = 0;
  const patterns = dashboardFixturePatterns(); let rawObjective = "Build the dashboard view";
  const server = await startSessionDashboard({ port: 0, capture: async () => snapshot, objectivePreviews: ids => {
    metadataReads++; assert.deepEqual(ids, ["d-000001"]);
    return { "d-000001": screenSessionObjective(rawObjective, patterns), "d-000002": { state: "available", preview: "unrelated", text: "unrelated", truncated: false } };
  } });
  try {
    const legacy = await get(server); assert.deepEqual(JSON.parse(legacy.body), snapshot); assert.equal(metadataReads, 0); assert.ok(!legacy.body.includes("objective"));
    const enriched = await get(server, "/v1/dashboard"); assert.equal(enriched.status, 200);
    const data = JSON.parse(enriched.body); assert.equal(data.schemaVersion, "ppa-session-dashboard/v1"); assert.deepEqual(data.inventory, snapshot);
    assert.equal(data.objectives.byDeployment["d-000001"].preview, rawObjective); assert.deepEqual(Object.keys(data.objectives.byDeployment), ["d-000001"]);
    assert.ok(Number.isFinite(Date.parse(data.objectives.capture.endedAt))); assert.equal(enriched.headers["cache-control"], "no-store");
    rawObjective = DISPLAY_MARKUP;
    const withheld = await get(server, "/v1/dashboard"); assert.equal(JSON.parse(withheld.body).objectives.byDeployment["d-000001"].state, "withheld");
    assert.ok(!withheld.body.includes(DISPLAY_MARKUP)); assert.equal(metadataReads, 2);
  } finally { await close(server); }
});
test("dashboard metadata failure preserves inventory; all data guards and shared capture admission remain", async () => {
  const snapshot = await captureSessions({}, fixture(), herdr), held = deferred<SessionSnapshot>(), entered = deferred<void>(); let captures = 0, reads = 0;
  const server = await startSessionDashboard({ port: 0, capture: async () => { captures++; if (captures === 1) { entered.resolve(); return held.promise; } return snapshot; }, objectivePreviews: () => { reads++; throw new Error("private objective infrastructure"); } });
  try {
    for (const [headers, method, status] of [[{ Cookie: "synthetic=1" }, "GET", 400], [{ Origin: "https://untrusted.example" }, "GET", 403], [{ "X-PPA-Sessions": "0" }, "GET", 403], [{}, "POST", 405]] as const) assert.equal((await get(server, "/v1/dashboard", headers, method)).status, status);
    assert.equal((await get(server, "/v1/dashboard?objective=true")).status, 400); assert.equal(captures, 0); assert.equal(reads, 0);
    const first = get(server, "/v1/dashboard"); await entered.promise; assert.equal((await get(server)).body, '{"error":"busy"}');
    held.resolve(snapshot); const result = JSON.parse((await first).body); assert.deepEqual(result.inventory, snapshot);
    assert.deepEqual(result.objectives.byDeployment["d-000001"], { state: "unavailable", reason: "metadata-unavailable" }); assert.equal(reads, 1);
    assert.ok(!JSON.stringify(result).includes("private objective"));
  } finally { held.resolve(snapshot); await close(server); }
});
test("only the guarded exact classic bookmark redirects; the retired assets never collect", async () => {
  let calls = 0;
  const unexpected = () => { calls++; throw new Error('must not collect'); };
  const server = await startSessionDashboard({ port: 0, capture: unexpected, objectivePreviews: unexpected,
    projectReaders: { projects: unexpected, tickets: unexpected, ticket: unexpected, sessions: unexpected }, worktrees: unexpected, branchDetails: unexpected });
  try {
    const redirect = await get(server, '/sessions-legacy', { Cookie: 'local=synthetic', 'Sec-Fetch-Site': 'none' });
    assert.equal(redirect.status, 302); assert.equal(redirect.headers.location, '/projects'); assert.equal(redirect.body, '');
    assert.equal(redirect.headers['cache-control'], 'no-store'); assert.equal(redirect.headers['set-cookie'], undefined);
    for (const path of ['/sessions-legacy?', '/sessions-legacy?repo=other', '/sessions-legacy/', '/dashboard.js', '/dashboard.css']) {
      const retired = await get(server, path); assert.equal(retired.status, 404, path); assert.equal(retired.headers.location, undefined);
    }
    for (const [headers, method, status] of [[{ Origin: 'https://untrusted.example' }, 'GET', 403],
      [{ 'Sec-Fetch-Site': 'same-site' }, 'GET', 403], [{ Authorization: 'synthetic' }, 'GET', 400],
      [{ 'Content-Length': '1' }, 'GET', 400], [{}, 'POST', 405]] as const) {
      assert.equal((await get(server, '/sessions-legacy', headers, method)).status, status);
    }
    assert.equal(calls, 0);
  } finally { await close(server); }
});
test("browser navigation and static assets ignore ambient cookies without relaxing data or origin guards", async () => {
  let reads = 0;
  const snapshot = await captureSessions({}, fixture(), herdr);
  const server = await startSessionDashboard({ port: 0, capture: async () => { reads++; return snapshot; } });
  const cookie = "unrelated-local-service=synthetic-fixture";
  try {
    for (const [path, body, site] of [["/projects", PROJECT_HTML, "none"], ["/projects.js", PROJECT_SCRIPT, "same-origin"], ["/projects.css", PROJECT_CSS, "same-origin"]] as const) {
      const result = await get(server, path, { Cookie: cookie, "Sec-Fetch-Site": site });
      assert.equal(result.status, 200, path); assert.equal(result.body, body);
      assert.equal(result.headers["cache-control"], "no-store"); assert.equal(result.headers["set-cookie"], undefined);
      assert.ok(!JSON.stringify(result).includes(cookie));
      assert.equal((await get(server, path, { Cookie: cookie, Origin: "https://untrusted.example" })).status, 403);
      assert.equal((await get(server, path, { Cookie: cookie, "Sec-Fetch-Site": "same-site" })).status, 403);
      assert.equal((await get(server, path, { Cookie: cookie, Authorization: "synthetic" })).status, 400);
    }
    assert.equal(reads, 0, "static requests never collect, with or without cookies");
    assert.equal((await get(server, "/v1/sessions", { Cookie: cookie })).status, 400);
    assert.equal((await get(server, "/v1/sessions", { "X-PPA-Sessions": "0" })).status, 403);
    assert.equal(reads, 0, "cookie-bearing or unmarked requests cannot collect");
    assert.deepEqual(JSON.parse((await get(server)).body), snapshot); assert.equal(reads, 1);
  } finally { await close(server); }
});
test("reject hostile methods/hosts/origins/headers/routes and filters before capture", async () => {
  let reads = 0;
  const server = await startSessionDashboard({ port: 0, capture: async () => { reads++; throw new Error("private"); } });
  try {
    const cases: Array<[string, Record<string, string>, string, number]> = [
      ["/v1/sessions", { Host: "evil.example" }, "GET", 400], ["/v1/sessions", { Host: `localhost:${port(server)}` }, "GET", 400],
      ["/v1/sessions", { Origin: "https://evil.example" }, "GET", 403], ["/", { "Sec-Fetch-Site": "cross-site" }, "GET", 403],
      ["/v1/sessions", { "Sec-Fetch-Site": "same-site" }, "GET", 403], ["/v1/sessions", { "X-PPA-Sessions": "0" }, "GET", 403],
      ["/v1/sessions", { Cookie: "session=synthetic" }, "GET", 400], ["/v1/sessions", { Authorization: "synthetic" }, "GET", 400],
      ["/v1/sessions", { "Content-Length": "1" }, "GET", 400], ["/v1/sessions", {}, "POST", 405], ["/v1/sessions", {}, "OPTIONS", 405],
      ["/v1/sessions?all=1", {}, "GET", 400], ["/v1/sessions?repo=x&repo=y", {}, "GET", 400], ["/v1/sessions?json=true", {}, "GET", 400],
      ["/v1/stop", {}, "GET", 404], ["//evil.example/v1/sessions", {}, "GET", 400], ["/../private", {}, "GET", 404], ["/?repo=x", {}, "GET", 404],
    ];
    for (const [path, headers, method, status] of cases) { const reply = await get(server, path, headers, method); assert.equal(reply.status, status, path); assert.equal(reply.headers["access-control-allow-origin"], undefined); }
    assert.equal(reads, 0);
    assert.equal((await get(server, "/v1/sessions", { Origin: `http://127.0.0.1:${port(server)}`, "Sec-Fetch-Site": "same-origin" })).status, 503);
    assert.equal(reads, 1);
  } finally { await close(server); }
});
test("capture failures are bounded; overlapping/disconnected requests never release an unsettled capture", async () => {
  const held = deferred<SessionSnapshot>(), entered = deferred<void>(); let reads = 0;
  const server = await startSessionDashboard({ port: 0, capture: async filters => { reads++; if (reads === 1) { entered.resolve(); return held.promise; } throw new Error("token=synthetic-private /private/path"); } });
  try {
    const first = get(server); await entered.promise;
    assert.deepEqual(JSON.parse((await get(server)).body), { error: "busy" }); assert.equal(reads, 1);
    server.closeAllConnections(); await assert.rejects(first);
    assert.equal((await get(server)).status, 503); assert.equal(reads, 1);
    held.resolve(await captureSessions({}, fixture(), herdr)); await new Promise(resolve => setImmediate(resolve));
    const result = await get(server); assert.equal(result.status, 503); assert.equal(result.body, '{"error":"capture-unavailable"}'); assert.equal(reads, 2);
  } finally { held.resolve(await captureSessions({}, fixture(), herdr)); await close(server); }
});
test("absolute connection deadline discards a late result, retains admission and permits later fresh capture", async () => {
  const held = deferred<SessionSnapshot>(), entered = deferred<void>(); let reads = 0;
  const snapshot = await captureSessions({}, fixture(), herdr);
  const server = await startSessionDashboard({ port: 0, deadlines: { overallMs: 80 }, capture: async () => { reads++; entered.resolve(); return reads === 1 ? held.promise : snapshot; } });
  try {
    const first = get(server); const failed = assert.rejects(first); await entered.promise; await failed;
    assert.equal((await get(server)).body, '{"error":"busy"}');
    held.resolve(snapshot); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(JSON.parse((await get(server)).body), snapshot);
  } finally { held.resolve(snapshot); await close(server); }
});
test("synchronous deadline overrun and oversized projection never publish a successful result", async () => {
  const snapshot = await captureSessions({}, fixture(), herdr);
  const server = await startSessionDashboard({ port: 0, deadlines: { overallMs: 40 }, capture: async () => {
    const until = performance.now() + 60; while (performance.now() < until) { /* Simulated non-preemptible local read. */ }
    return snapshot;
  } });
  try { await assert.rejects(get(server)); } finally { await close(server); }
  const large = await startSessionDashboard({ port: 0, capture: async () => ({ ...snapshot, scope: "x".repeat(DASHBOARD_LIMITS.responseBytes) } as SessionSnapshot) });
  try { const result = await get(large); assert.equal(result.status, 503); assert.equal(result.body, '{"error":"response-limit"}'); } finally { await close(large); }
});
test("partial headers, oversized headers, duplicate Host, upgrade and CONNECT cannot collect", async () => {
  let reads = 0;
  const server = await startSessionDashboard({ port: 0, deadlines: { headerMs: 50, overallMs: 200 }, capture: async () => { reads++; throw new Error(); } });
  try {
    for (const raw of ["GET / HTTP/1.1\r\n", `GET /v1/sessions HTTP/1.1\r\nHost: 127.0.0.1:${port(server)}\r\nHost: evil\r\n\r\n`, `GET / HTTP/1.1\r\nX-Large: ${"x".repeat(DASHBOARD_LIMITS.headerBytes)}\r\n\r\n`, "CONNECT local:80 HTTP/1.1\r\nHost: local\r\n\r\n", "GET / HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"]) {
      await new Promise<void>((resolve, reject) => { const socket = connect(port(server), "127.0.0.1", () => socket.write(raw)); socket.on("data", () => {}); socket.on("error", reject); socket.on("close", () => resolve()); });
    }
    assert.equal(reads, 0);
  } finally { await close(server); }
});
test("PID reuse and concurrent exit retain diagnostic truth through HTTP; missing HerdR stays explicit", async () => {
  const host = fixture(); let anchors = 0;
  host.anchor = () => (++anchors > 1 ? { ...fp, startTimeTicks: "999" } : fp);
  const server = await startSessionDashboard({ port: 0, capture: filters => captureSessions(filters, host, { ...herdr, roster: async () => { throw new Error("private socket"); } }) });
  try {
    const result: SessionSnapshot = JSON.parse((await get(server, "/v1/sessions?all=true")).body);
    assert.equal(result.rows[0]!.process.state, "unverified"); assert.equal(result.rows[0]!.herdr.state, "unknown"); assert.equal(result.coverage.complete, false);
    host.anchor = () => fp; host.process = () => ({ kind: "exited" });
    assert.equal(JSON.parse((await get(server)).body).rows.length, 0);
  } finally { await close(server); }
});
