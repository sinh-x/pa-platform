// Run after both packages build. Pass Playwright's module path and a Chromium executable.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { chromium } = await import(process.argv[2]);
const base = mkdtempSync(join(tmpdir(), "daily-browser-"));
process.env.PA_AI_USAGE_HOME = base;
const { startSessionDashboard } =
  await import("../../packages/pi-pa/dist/session-dashboard-server.js");
const dir = join(base, "statistics", "daily-facts");
mkdirSync(dir, { recursive: true });
const date = "2026-12-10";
const file = join(dir, date + ".json");
const sections = {};
for (const [name, data] of Object.entries({
  tickets: { projects: { alpha: { reopened: 1 } } },
  deployments: { count: 4, missingLog: 2, groups: [] },
  aiUsage: { rows: [{ model: "M", calls: 3, usd: null }] },
  questions: {
    records: [{ topic: "Release", text: "Ship today?", header: "<img src=x>" }],
  },
  disk: {
    comparisonDate: "2026-12-08",
    roots: [{ root: "alpha", bytes: 120, change: 20 }],
  },
  layout: {
    roots: [
      {
        root: "alpha",
        undocumented: [{ folder: "one" }],
        duplicates: Array(120000).fill({
          locations: Array.from(
            { length: 9 },
            (_, i) => (i ? "alpha" : "beta") + "/example-" + i,
          ),
        }),
      },
    ],
  },
}))
  sections[name] = {
    kind: ["disk", "layout"].includes(name) ? "snapshot" : "history",
    status: "ok",
    data,
  };
Object.assign(sections.questions, {
  status: "partial",
  coverage: { observed: 2, total: 3 },
  reason: "One session missing",
});
const payload = JSON.stringify({
  date,
  schemaVersion: "pa-daily-facts/v1",
  timezone: "Asia/Ho_Chi_Minh",
  generatedAt: "2026-12-16T00:00:00Z",
  sections,
}).padEnd(35639583);
assert.equal(Buffer.byteLength(payload), 35639583);
writeFileSync(file, payload);
const older = "2026-12-09";
writeFileSync(
  join(dir, older + ".json"),
  JSON.stringify({
    date: older,
    schemaVersion: "pa-daily-facts/v1",
    timezone: "Asia/Ho_Chi_Minh",
    generatedAt: "2026-12-16T00:00:00Z",
    sections: { ...sections, layout: {} },
  }),
);
const start = performance.now(),
  timings = [];
const mark = (label) =>
  timings.push([label, Math.round(performance.now() - start)]);
function work(label) {
  mark(label + " start");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  mark(label + " end");
}
let state = "uncertain";
const server = await startSessionDashboard({
  port: 0,
  projectReaders: {
    projects: () => ({
      state: "complete",
      data: [
        { key: "alpha", label: "Alpha" },
        { key: "beta", label: "Beta" },
      ],
    }),
    tickets: () => {
      work("tickets");
      return {
        state: "partial",
        capture: { endedAt: new Date().toISOString() },
        data: {
          totals: () => null,
          observedOutstanding: (k) => (k === "beta" ? 3 : 0),
          attention: (k) => ({
            count: null,
            observed: k === "beta" ? [{ id: "B-1", blocker: "B-2" }] : [],
          }),
        },
      };
    },
    sessions: async () => {
      work("processes");
      return {
        state: state === "zero" ? "complete" : "partial",
        data: {
          countsComplete: state !== "uncertain",
          rows: state === "alpha" ? [{ project: "alpha" }] : [],
        },
      };
    },
  },
});
let browser;
try {
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (r.url().includes("?date=")) mark("request");
  });
  page.on("response", (r) => {
    if (r.url().includes("?date=")) mark("response");
  });
  await page.route("**/v2/projects", async (route) => {
    if (!timings.some(([key]) => key === "request"))
      await page.waitForRequest("**/v2/daily-facts?date=*");
    await route.continue();
  });
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.locator("#daily summary").last().waitFor();
  mark("render");
  await page.waitForSelector("#refresh:enabled");
  console.log(timings);
  const at = (label) => timings.find(([key]) => key === label)[1];
  assert.ok(at("response") - at("request") < 15000);
  for (const label of ["tickets", "processes"])
    assert.ok(
      at("request") < at(label + " end") &&
        at("response") > at(label + " start"),
    );
  if (process.argv[4])
    await page.screenshot({
      path: join(process.argv[4], "overview.png"),
      fullPage: true,
    });
  assert.equal(await page.locator("#daily summary").count(), 6);
  for (const summary of await page.locator("#daily summary").all())
    await summary.press("Enter");
  if (process.argv[4])
    await page
      .locator("#daily")
      .screenshot({ path: join(process.argv[4], "facts.png") });
  const text = await page.locator("#daily").innerText();
  for (const expected of [
    "Ship today?",
    "One session missing",
    "120000 duplicate groups",
    "+20",
    "Snapshot time unavailable",
    "2026-12-08",
    "2 missing logs",
    "1 reopened",
    "3 calls",
  ])
    assert.ok(text.includes(expected), expected);
  assert.equal(await page.locator("#daily img").count(), 0);
  const cards = page.locator(".project-grid section");
  assert.equal(await cards.count(), 2);
  assert.match(await page.locator("main").innerText(), /3 observed/);
  async function refresh(next, count) {
    state = next;
    await page.click("#refresh");
    await page.waitForSelector("#refresh:enabled");
    assert.equal(await cards.count(), count);
  }
  await refresh("alpha", 1);
  await refresh("zero", 2);
  await refresh("uncertain", 2);
  await page.click("#show-all-projects");
  await page.click("#show-all-projects");
  await refresh("alpha", 2);
  assert.equal(
    await cards.getByText("Verified open", { exact: true }).count(),
    1,
  );
  rmSync(file);
  await page.getByText("Retry Daily Facts").click();
  await page.getByText(/Day missing/).waitFor();
  writeFileSync(file, payload);
  await page.getByText("Retry Daily Facts").click();
  await page.locator("#daily summary").last().waitFor();
  const picker = page.locator("#daily select");
  await picker.selectOption(older);
  await page.getByText(/Historical · 2026-12-09/).waitFor();
  assert.equal(await page.locator("#daily summary").count(), 6);
  assert.match(
    await page.locator("#daily").innerText(),
    /Layout drift · unavailable/,
  );
  let busy = 0;
  await page.route("**/v2/daily-facts?date=" + date, async (route) => {
    busy++;
    await new Promise((done) => setTimeout(done, 120));
    await route.fulfill({ status: 503, json: { error: "busy" } });
  });
  await picker.selectOption(date);
  await picker.selectOption(older);
  await page.getByText(/Historical · 2026-12-09/).waitFor();
  assert.equal(busy, 1);
  await picker.selectOption(date);
  await page.getByText(/unavailable.*busy/).waitFor();
  assert.equal(busy, 3);
  await page.unroute("**/v2/daily-facts?date=" + date);
  await page.route("**/v2/project*", (route) => route.abort());
  await page.reload();
  await page.waitForSelector("#refresh:enabled");
  await page.locator("#daily summary").last().waitFor();
  assert.match(
    await page.locator("#status").innerText(),
    /Sessions: unavailable/,
  );
  await page.route("**/v2/daily-facts?date=" + older, () => {});
  await picker.selectOption(older);
  await page
    .getByText(/Daily Facts 2026-12-09 unavailable/)
    .waitFor({ timeout: 18000 });
  assert.equal(await page.locator("#refresh").isEnabled(), true);
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  server.close();
  rmSync(base, { recursive: true, force: true });
}
