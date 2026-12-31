// The shared dashboard shell on invented data. Run after both packages build.
//   node <this file> <playwright module> <chromium> [screenshot folder]
// Every reader is synthetic, so no Treehouse pool, registry or ticket store is read.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [playwright, executablePath, folder] = process.argv.slice(2);
const base = realpathSync(mkdtempSync(join(tmpdir(), "shell-browser-")));
const tickets = join(base, "tickets"), facts = join(base, "usage", "statistics", "daily-facts"), config = join(base, "config");
for (const path of [tickets, facts, config]) mkdirSync(path, { recursive: true });
Object.assign(process.env, { TZ: "UTC", PA_AI_USAGE_HOME: join(base, "usage"), PA_REGISTRY_DB: join(base, "usage", "registry.db"), PA_PLATFORM_CONFIG: config, PA_PLATFORM_HOME: config, XDG_CONFIG_HOME: join(base, "xdg") });
delete process.env.PA_SQLITE_NATIVE_BINDING;
const core = path => import(`../../packages/pa-core/dist/${path}`);
const { readDashboardProjects, readProjectDashboardTicket, readProjectDashboardTickets } = await core("index.js");
const { buildDayView } = await core("daily-activity/day-view.js");
const { startSessionDashboard } = await import("../../packages/pi-pa/dist/session-dashboard-server.js");
const { chromium } = await import(playwright);

// ---- Invented data ----

const LONG_BRANCH = "feature/DOC-91-rename-the-sample-panel-and-keep-every-long-invented-branch-name-readable";
const HOSTILE = "<img src=x> Rename the sample panel";
const PROJECTS = ["archive-lab", "docs-lab", "gadget", "sample-andafit-movement", "widget"];
const save = (id, project, status, title, extra = {}) => writeFileSync(join(tickets, `${id}.json`), JSON.stringify({ id, project, status, title, priority: "medium", assignee: "builder", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z", ...extra }));
save("DOC-91", "docs-lab", "implementing", HOSTILE, { description: "Invented description" });
for (const [i, status] of ["idea", "requirement-review", "pending-approval", "pending-implementation", "review-uat"].entries()) save(`DOC-${i + 1}`, "docs-lab", status, `Invented documentation ticket ${i + 1}`);
save("DOC-7", "docs-lab", "implementing", "Wait for the first sample", { blockedBy: ["DOC-1"] });
save("DOC-8", "docs-lab", "done", "Finished sample");
save("WID-1", "widget", "implementing", "Draw a sample widget");
const day = "2026-12-10", section = data => ({ kind: "history", status: "ok", data });
writeFileSync(join(facts, `${day}.json`), JSON.stringify({ date: day, schemaVersion: "pa-daily-facts/v1", timezone: "Asia/Ho_Chi_Minh", generatedAt: "2026-12-11T00:00:00Z", sections: {
  tickets: section({ projects: { "docs-lab": { reopened: 1 } } }), deployments: section({ count: 4, missingLog: 2, groups: [] }), aiUsage: section({ rows: [] }), questions: section({ records: [] }),
  disk: { kind: "snapshot", status: "ok", data: { roots: [] } }, layout: { kind: "snapshot", status: "ok", data: { roots: [] } } } }));

let projectKeys = PROJECTS, openIn = { "docs-lab": 3, gadget: 1, "sample-andafit-movement": 12, widget: 2 }, counted = true;
const capture = () => ({ startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
const sessionRows = () => Object.entries(openIn).flatMap(([project, count]) => Array.from({ length: count }, (_, i) => ({
  project, ticket: project === "docs-lab" && !i ? "DOC-91" : null, deploymentId: `d-${project.length}${i}0abc`, team: "builder", mode: "implement", registryStatus: "running", liveness: "verified-open",
  elapsedMinutes: 65 + i, activity: { state: i ? "idle" : "working", observedAt: new Date().toISOString() }, placement: "mapped", objective: { state: "available", text: "Check the invented fixture", preview: "Check the invented fixture", truncated: false },
  location: { session: "main", workspaceId: "w1", workspaceLabel: "Design", tabId: `t${i % 2}`, tabLabel: `Tab ${i % 2 + 1}` },
})));
const slots = [
  ["1", LONG_BRANCH, "leased", { state: "verified", id: "DOC-91" }], ["2", "develop", "available", { state: "no-active-lease" }], ["3", "feature/DOC-7-wait", "dirty", { state: "unknown" }],
  ["4", null, "damaged", { state: "no-active-lease" }], ["5", "feature/DOC-2-sample", "in-use", { state: "verified", id: "DOC-2" }], ["6", null, "unverified", { state: "unknown" }],
];
let poolReads = 0;
const options = {
  dailyFacts: { now: () => Date.parse("2026-12-10T06:00:00Z"),
    read: async () => ({ state: "observed", version: "a".repeat(64), facts: {
      version: 1, date: day, timezone: "Asia/Ho_Chi_Minh", observedAt: "2026-12-10T06:00:00.000Z",
      coverage: { tickets: "complete", deployments: "complete" }, tickets: [], deployments: [],
    } }),
    collect: async () => ({ state: "saved", version: "a".repeat(64), observedAt: "2026-12-10T06:00:00.000Z" }) },
  port: 0,
  projectReaders: {
    projects: () => readDashboardProjects(() => Object.fromEntries(projectKeys.map(key => [key, { path: join(base, key) }]))),
    tickets: () => readProjectDashboardTickets(tickets),
    ticket: (project, id) => readProjectDashboardTicket(project, id, tickets),
    sessions: async () => ({ state: counted ? "complete" : "partial", reasons: counted ? [] : ["process-liveness-unverified"], capture: capture(), data: { rows: sessionRows(), countsComplete: counted, topologyComplete: true, objectives: { state: "observed", observedAt: new Date().toISOString() } } }),
  },
  worktrees: async () => { poolReads++; return { state: "complete", capture: capture(), data: { presence: "present", maxTrees: 16, base: "develop", baseOrigin: "configured", sampledCount: slots.length, rows: slots.map(([slot, branch, status, ticket]) => ({ slot, branch, detached: slot === "4", status, ticket })) } }; },
  branchDetails: async () => ({ state: "unavailable", reason: "branch-missing", capture: capture() }),
};
const activity = async ({ day, filters }) => buildDayView({ day, filters, records: { tickets: [], sessions: [], commits: [], events: [] },
  coverage: ["registry", "ticket", "task", "activity-log", "file-time", "git", "delivery"].map(source => ({ source, state: "complete", reasons: [], readAt: new Date().toISOString(), cutoffAt: new Date().toISOString() })) });

// ---- Checks ----

const servers = [];
let browser;
try {
  servers.push(await startSessionDashboard({ ...options, activity }), await startSessionDashboard(options));
  const [origin, plain] = servers.map(server => `http://127.0.0.1:${server.address().port}`);
  browser = await chromium.launch({ executablePath });
  const errors = [];
  const shot = (page, name, settings = {}) => folder ? page.screenshot({ path: join(folder, `${name}.png`), ...settings }) : undefined;
  async function open(path = "/", { url = origin, ...context } = {}) {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, ...context })).newPage();
    page.setDefaultTimeout(8_000);
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error" && !message.location().url.endsWith("/favicon.ico")) errors.push(`${message.text()} ${message.location().url}`); });
    await page.goto(url + path);
    if (!path.startsWith("/activity")) await ready(page);
    return page;
  }
  const ready = page => page.waitForFunction(() => document.querySelector("#refresh:enabled") && /^Projects: /.test(document.querySelector("#status").textContent) && !/Refreshing/.test(document.querySelector("#status").textContent));
  const titled = (page, text) => page.waitForFunction(value => document.querySelector("#page-title").textContent === value, text);
  const go = async (page, hash, text) => { await page.evaluate(value => { location.hash = value; }, hash); await titled(page, text); await page.waitForSelector("#refresh:enabled"); };
  const fits = async (page, name) => {
    const wide = await page.evaluate(() => {
      const width = document.documentElement.clientWidth;
      // A control may end outside the screen only inside a region that scrolls by itself.
      const clipped = [...document.querySelectorAll("a,button,select,input,summary,h1,h2,h3,td,th")].filter(item => { const box = item.getBoundingClientRect(); return box.width > 2 && box.height > 2 && !item.closest(".skip") && (box.right > width + 1 || box.left < -1); });
      return { over: document.documentElement.scrollWidth - width, clipped: clipped.map(item => item.outerHTML.slice(0, 90)) };
    });
    assert.deepEqual(wide, { over: 0, clipped: [] }, `${name} does not fit`);
  };
  const box = (page, selector) => page.locator(selector).first().boundingBox();
  const marked = page => page.locator("aside [aria-current]:not([aria-current=true])").evaluateAll(items => items.map(item => [item.getAttribute("href"), item.getAttribute("aria-current")]));
  const group = (page, label) => page.locator(".nav-group").filter({ has: page.locator("h3", { hasText: new RegExp(`^${label}$`) }) });
  const focused = page => page.evaluate(() => document.activeElement.id || document.activeElement.getAttribute("aria-label") || document.activeElement.textContent);

  // Overview. The rail of both pages has the same size and the same positions.
  const page = await open();
  const railParts = ["aside", ".logo", "#nav > nav a:nth-child(1)", "#nav > nav a:nth-child(2)", "#nav > nav a:nth-child(3)", ".foot"];
  const rail = async target => { const boxes = []; for (const part of railParts) boxes.push(await box(target, part)); return boxes; };
  const look = target => target.evaluate(() => ["body", "aside", "#nav > nav a:nth-child(2)", "h1", "#refresh", ".foot"].map(part => { const { font, color, backgroundColor } = getComputedStyle(document.querySelector(part)); return [part, font, color, backgroundColor]; }));
  const daily = await open("/activity");
  await daily.waitForSelector("#results:not([hidden])");
  assert.deepEqual(await rail(page), await rail(daily));
  assert.deepEqual(await look(page), await look(daily));
  for (const part of ["h1", "#refresh"]) assert.deepEqual((await box(page, part)).y, (await box(daily, part)).y, part);
  assert.equal((await box(page, "aside")).width, 234);
  assert.deepEqual(await marked(page), [["#/", "page"]]);
  assert.match(await page.locator("#observed").innerText(), /Worktrees may update Treehouse pool metadata/);
  assert.match(await page.locator("aside").innerText(), /Local only[\s\S]*Do not proxy, forward, or share/);
  await fits(page, "overview");
  // At rest the list has one compact row per project with open sessions.
  assert.deepEqual(await page.locator(".nav-group h3").allInnerTexts(), PROJECTS.slice(1));
  assert.deepEqual(await page.locator(".nav-count").allInnerTexts(), ["3", "1", "12", "2"]);
  assert.equal(await page.locator("#sidebar nav:visible").count(), 0);
  assert.ok((await box(page, ".nav-row")).height <= 40);
  await page.click("#show-all-projects");
  assert.equal(await page.locator(".project-grid section").count(), PROJECTS.length);
  assert.deepEqual(await page.locator(".metric").allInnerTexts(), ["18", "8", "1"]);
  await shot(page, "overview-desktop"); await shot(page, "overview-desktop-full", { fullPage: true });

  // Any project opens by keyboard, and the choice survives a refresh with its focus.
  const toggle = page.getByRole("button", { name: "widget views" });
  await toggle.focus(); await page.keyboard.press("Enter");
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.deepEqual(await group(page, "widget").locator("nav a:visible").evaluateAll(links => links.map(link => link.getAttribute("href"))), ["overview", "sessions", "tickets", "worktrees"].map(view => `#/widget/${view}`));
  await page.evaluate(() => document.querySelector("#refresh").click());
  await ready(page);
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await focused(page), "widget views");
  await page.keyboard.press("Space");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await page.keyboard.press("Enter");
  await shot(page, "navigation-expanded-desktop");

  // Worktrees from the rail: one pool read, readable slots and exact active states.
  await group(page, "docs-lab").locator("h3 a").click(); await titled(page, "docs-lab");
  await group(page, "docs-lab").locator("nav a", { hasText: "Worktrees" }).click(); await titled(page, "docs-lab / Worktrees");
  await page.waitForSelector(".worktree-table");
  assert.equal(poolReads, 1);
  assert.deepEqual(await marked(page), [["#/docs-lab/worktrees", "page"]]);
  assert.equal(await group(page, "docs-lab").locator("h3 a").getAttribute("aria-current"), "true");
  assert.deepEqual((await page.locator("#crumbs").innerText()).split(/\s+/), ["Projects", "docs-lab", "Worktrees"]);
  assert.equal(await page.locator("#refresh").innerText(), "Refresh Worktrees");
  assert.match(await page.locator("#view").innerText(), /can update Treehouse pool metadata/);
  assert.deepEqual(await page.locator("tbody .pill").allInnerTexts(), ["Leased", "Available", "Dirty", "Damaged", "In use", "Unverified"]);
  assert.equal(await page.locator("tbody .pill svg").count(), slots.length);
  assert.ok(await page.locator("tbody td:nth-child(4)").evaluateAll(cells => cells.every(cell => cell.getClientRects().length === 1 && cell.scrollWidth <= cell.clientWidth && getComputedStyle(cell).whiteSpace === "nowrap")), "ticket IDs stay on one line");
  assert.deepEqual([await page.getByRole("rowheader").count(), await page.getByRole("columnheader").count()], [slots.length, 4]);
  await fits(page, "worktrees");
  await shot(page, "worktrees-desktop");
  await group(page, "gadget").locator("button").click();
  assert.equal(poolReads, 1, "opening a group reads nothing");
  await page.click("#refresh"); await page.waitForSelector("#refresh:enabled");
  assert.equal(poolReads, 2);
  // The branch and ticket popups return to the same row.
  for (const link of ["[data-worktree-branch]", "[data-worktree-ticket]"]) {
    await page.locator(link).first().click(); await page.waitForSelector("#ticket-modal[open]");
    await page.keyboard.press("Escape"); await page.waitForSelector("#ticket-modal:not([open])", { state: "attached" });
    assert.ok(await page.locator(link).first().evaluate(item => item === document.activeElement), link);
  }
  assert.equal(poolReads, 2);

  // The other views, then back and forward.
  await page.locator("#view > .scope-nav a", { hasText: "Sessions" }).click(); await titled(page, "docs-lab / Sessions");
  assert.equal(await page.locator(".session-grid .card").count(), 3);
  await fits(page, "sessions"); await shot(page, "sessions-desktop");
  await page.locator("#view > .scope-nav a", { hasText: "Tickets" }).click(); await titled(page, "docs-lab / Tickets");
  await page.waitForSelector("[data-ticket=DOC-91]");
  assert.equal(await page.locator("#view img").count(), 0);
  assert.ok((await page.locator("[data-ticket=DOC-91]").innerText()).includes(HOSTILE));
  await fits(page, "tickets"); await shot(page, "tickets-desktop");
  await page.locator("[data-ticket=DOC-91]").click(); await page.waitForSelector("#ticket-modal .ticket-detail-grid");
  await shot(page, "ticket-dialog-desktop");
  await page.keyboard.press("Escape"); await page.waitForSelector("#ticket-modal:not([open])", { state: "attached" });
  assert.equal(await page.evaluate(() => document.activeElement.dataset.ticket), "DOC-91");
  await page.goBack(); await titled(page, "docs-lab / Sessions");
  assert.deepEqual(await marked(page), [["#/docs-lab/sessions", "page"]]);
  await page.goForward(); await titled(page, "docs-lab / Tickets");
  assert.deepEqual(await marked(page), [["#/docs-lab/tickets", "page"]]);
  await go(page, "#/widget/overview", "widget");
  assert.equal(await group(page, "docs-lab").locator("nav").isVisible(), false);
  assert.ok(await group(page, "widget").locator("nav").isVisible());
  // A project without open sessions is not in the rail, but its page works.
  await go(page, "#/archive-lab/worktrees", "archive-lab / Worktrees");
  assert.deepEqual(await marked(page), []);

  // Daily Facts: from its link, from a direct address, and out again.
  await page.click("#all"); await titled(page, "All projects overview");
  // A fresh overview initially says All until session counts arrive.
  // Start from the settled default so Back works with or without caching.
  await page.uncheck("#show-all-projects");
  await titled(page, "Active projects overview");
  const overviewUrl = page.url();
  await page.click("#daily-link");
  await page.waitForURL("**/daily-facts");
  await page.locator("#totals h2").waitFor();
  assert.deepEqual(await marked(page), [["/daily-facts", "page"]]);
  await page.goBack(); await ready(page);
  assert.equal(page.url(), overviewUrl);
  await titled(page, "Active projects overview");
  assert.deepEqual(await marked(page), [["#/", "page"]]);
  await daily.locator("aside a", { hasText: "Daily Facts" }).click(); await daily.waitForURL("**/daily-facts");
  await daily.locator("#totals h2").waitFor();
  assert.deepEqual(await marked(daily), [["/daily-facts", "page"]]);
  await shot(daily, "daily-facts-desktop");
  await daily.locator("aside a", { hasText: "Daily activity" }).click(); await daily.waitForURL("**/activity");
  await daily.context().close();

  // Direct addresses, including a ticket and a branch on their own.
  for (const [path, heading] of [["/#/docs-lab/worktrees", "docs-lab / Worktrees"], ["/#/widget/sessions", "widget / Sessions"], ["/#/docs-lab/tickets/DOC-91", /^DOC-91 · /], [`/#/docs-lab/worktrees/branch/${encodeURIComponent(LONG_BRANCH)}`, "Branch Details"]]) {
    const direct = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await direct.goto(origin + path);
    await direct.locator("h1:visible", { hasText: heading }).waitFor();
    // The rail finds the project even when only a ticket or branch was asked for.
    const [project, view] = path.slice(3).split("/");
    assert.equal(await direct.locator("aside [aria-current=page]").getAttribute("href"), `#/${project}/${view}`);
    assert.equal(await group(direct, project).locator("h3 a").getAttribute("aria-current"), "true");
    assert.equal(await direct.locator("h1:visible").count(), 1, path);
    if (heading === "docs-lab / Worktrees") await direct.waitForSelector(".worktree-table");
    await fits(direct, path);
    if (path.includes("DOC-91") && path.includes("tickets")) await shot(direct, "ticket-page-desktop");
    await direct.close();
  }

  // Incomplete counts stay in words, not only in colour.
  counted = false;
  await page.click("#refresh"); await ready(page);
  assert.deepEqual(await page.locator(".nav-count").allInnerTexts(), ["3+", "1+", "12+", "2+"]);
  assert.equal(await group(page, "widget").locator("h3 a").getAttribute("aria-label"), "widget, 2 observed (partial) verified-open");
  assert.match(await page.locator(".metrics").innerText(), /18 observed \(partial\)/);
  counted = true;

  // A long list scrolls inside the rail and shows the selected project.
  projectKeys = [...PROJECTS, ...Array.from({ length: 40 }, (_, i) => `sample-${String(i + 1).padStart(2, "0")}`)];
  const few = openIn; openIn = Object.fromEntries(projectKeys.map(key => [key, 1]));
  const long = await open("/#/widget/sessions");
  assert.equal(await long.locator(".nav-group").count(), projectKeys.length);
  assert.ok(await long.locator(".nav-group nav:visible").evaluate(item => { const { top, bottom } = item.getBoundingClientRect(); return top >= 0 && bottom <= innerHeight; }), "the selected project is in view");
  assert.equal(await long.evaluate(() => scrollY), 0);
  await shot(long, "navigation-long-list");
  await long.context().close();
  projectKeys = PROJECTS; openIn = few;

  // Without an activity reader there is no activity link, and nothing else moves.
  const without = await open("/", { url: plain });
  assert.deepEqual(await without.locator("#nav > nav a").allInnerTexts(), ["Overview · All projects", "Daily Facts"]);
  assert.equal((await without.request.get(`${plain}/activity`)).status(), 404);
  await go(without, "#/docs-lab/worktrees", "docs-lab / Worktrees"); await without.waitForSelector(".worktree-table");
  await without.context().close();

  // Narrow screens and 200% zoom: everything fits, and the menu works by keyboard.
  const sizes = [["360", { viewport: { width: 360, height: 740 } }], ["zoom-200", { viewport: { width: 640, height: 450 }, deviceScaleFactor: 2 }]];
  for (const [name, context] of sizes) {
    const small = await open("/", context);
    assert.ok(await small.locator("#nav").isHidden());
    await shot(small, `overview-${name}`); await shot(small, `overview-${name}-full`, { fullPage: true });
    await fits(small, `${name} overview`);
    assert.ok((await small.locator("#observed").innerText()).includes("Do not proxy, forward, or share"));
    const button = small.locator("#menu");
    await small.keyboard.press("Tab");
    assert.equal(await focused(small), "skip"); await small.keyboard.press("Tab");
    assert.equal(await focused(small), "menu");
    assert.notEqual(await button.evaluate(item => getComputedStyle(item).outlineStyle), "none");
    await small.keyboard.press("Enter");
    assert.deepEqual([await button.getAttribute("aria-expanded"), await small.locator("#nav").isVisible()], ["true", true]);
    await small.keyboard.press("Tab");
    assert.equal(await focused(small), "all");
    await small.keyboard.press("Escape");
    assert.deepEqual([await focused(small), await button.getAttribute("aria-expanded"), await small.locator("#nav").isVisible()], ["menu", "false", false]);
    await small.keyboard.press("Enter");
    await small.getByRole("button", { name: "docs-lab views" }).press("Enter");
    await fits(small, `${name} menu`); await shot(small, `navigation-${name}`);
    await group(small, "docs-lab").locator("nav a", { hasText: "Worktrees" }).press("Enter");
    await titled(small, "docs-lab / Worktrees"); await small.waitForSelector(".worktree-table");
    assert.deepEqual([await small.locator("#nav").isVisible(), await focused(small)], [false, "content"]);
    await fits(small, `${name} worktrees`);
    // The long branch wraps inside its row and nothing hides its end.
    const branch = await small.locator("[data-worktree-branch]").first().evaluate(item => { const own = item.getBoundingClientRect(), table = item.closest(".worktree-table"); return { text: item.textContent, inside: own.right <= table.getBoundingClientRect().right, scrolls: table.scrollWidth - table.clientWidth, width: own.width }; });
    assert.deepEqual([branch.text, branch.inside, branch.scrolls], [LONG_BRANCH, true, 0]);
    assert.ok(branch.width > 200, `the branch column is ${branch.width}px wide`);
    assert.equal(await small.getByRole("rowheader").count(), slots.length);
    await shot(small, `worktrees-${name}`); await shot(small, `worktrees-${name}-full`, { fullPage: true });
    for (const view of ["Sessions", "Tickets"]) {
      await small.locator("#view > .scope-nav a", { hasText: view }).click(); await titled(small, `docs-lab / ${view}`);
      if (view === "Tickets") await small.waitForSelector("[data-ticket]");
      await fits(small, `${name} ${view}`); await shot(small, `${view.toLowerCase()}-${name}`);
    }
    await small.locator("[data-ticket=DOC-91]").click(); await small.waitForSelector("#ticket-modal .ticket-detail-grid");
    await fits(small, `${name} ticket`); await shot(small, `ticket-dialog-${name}`);
    await small.getByRole("button", { name: "Close" }).click(); await small.waitForSelector("#ticket-modal:not([open])", { state: "attached" });
    await button.click(); await small.click("#daily-link");
    await small.waitForURL("**/daily-facts");
    await small.locator("#totals h2").waitFor();
    assert.equal(await small.locator("#nav").isVisible(), false);
    await fits(small, name + " Daily Facts");
    await small.context().close();
  }

  // The dark palette is the one of the activity page.
  const dark = await open("/#/docs-lab/worktrees", { colorScheme: "dark" });
  await dark.waitForSelector(".worktree-table");
  assert.equal(await dark.locator(".panel").first().evaluate(item => getComputedStyle(item).backgroundColor), "rgb(24, 46, 61)");
  await shot(dark, "worktrees-dark");
  await dark.context().close();

  assert.deepEqual(errors, []);
  console.log(`Shell checks passed with ${poolReads} pool reads.`);
} finally {
  await browser?.close();
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  rmSync(base, { recursive: true, force: true });
}
