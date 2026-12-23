// Daily activity page on invented data. Run after both packages build.
//   Browser checks: node <this file> <playwright module> <chromium> [screenshot folder]
//   Rehearsal:      node <this file> --rehearse
// The rehearsal builds disposable PA records of a realistic size and a Git
// repository, reads them with the real collector, and compares the served counts
// with what it created. Then it adds eight larger repositories and reads again.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Every path that PA resolves stays in one temporary folder, set before PA loads.
const base = realpathSync(mkdtempSync(join(tmpdir(), "activity-browser-")));
const registryPath = join(base, "usage", "deployments", "registry.db"), config = join(base, "config");
mkdirSync(join(base, "usage", "deployments"), { recursive: true });
mkdirSync(config);
Object.assign(process.env, { TZ: "UTC", PA_AI_USAGE_HOME: join(base, "usage"), PA_REGISTRY_DB: registryPath, PA_PLATFORM_CONFIG: config, PA_PLATFORM_HOME: config, XDG_CONFIG_HOME: join(base, "xdg") });
delete process.env.PA_SQLITE_NATIVE_BINDING; // An installed PA sets this for its own Node build.
const core = path => import(`../../packages/pa-core/dist/${path}`);
const { buildDayView } = await core("daily-activity/day-view.js");
const { resolveLocalDay } = await core("daily-activity/local-day.js");
const { startSessionDashboard } = await import("../../packages/pi-pa/dist/session-dashboard-server.js");

const VIETNAM = "Asia/Ho_Chi_Minh", NEW_YORK = "America/New_York";
const text = value => ({ state: "available", value });
const hash = value => value.toString(16).padStart(6, "0");
const covered = (at, gaps = {}) => ["registry", "ticket", "task", "activity-log", "file-time", "git", "delivery"].map(source => ({ source, state: gaps[source] ? "unavailable" : "complete", reasons: gaps[source] ? [gaps[source]] : [], readAt: at, cutoffAt: at }));

// ---- Invented days ----

const NOW = "2026-12-22T17:35:00+07:00";
const ict = (day, time) => `2026-12-${day}T${time}:00+07:00`;
const exit = at => ({ kind: "exit", occurredAt: at, cause: "completed" });
let serial = 0;
function run(ticket, startedAt, endedAt, fields = {}) {
  return { id: `d-${hash(++serial)}`, repo: "widget", launchTicket: ticket, currentTicket: ticket, team: "builder", mode: "implement", runtime: "pi", objective: text("Check the invented fixture"),
    status: endedAt ? "success" : "running", startedAt, end: endedAt ? exit(endedAt) : null, activity: [], ...fields };
}
function commit(ticketId, committedAt, fields = {}) {
  return { sha: hash(++serial).padEnd(40, "c"), repo: "widget", committedAt, subject: text("Adjust the invented fixture"), ticketId, association: ticketId ? "linked" : "unassigned", run: { state: "unknown" }, ...fields };
}
function event(ticketId, occurredAt, action, fields = {}) {
  const nativeId = String(++serial);
  return { key: `ticket:${nativeId}`, source: "ticket", nativeId, sourceOrder: serial, kind: "ticket-changed", occurredAt, observedAt: null, confidence: "recorded", project: "widget", ticketId, repo: null, action, actor: text("builder"), detail: text(`Invented record ${nativeId}`), ...fields };
}
const ticket = (id, project, title) => ({ id, project, title: text(title), status: "implementing", statusObservedAt: NOW });

const HOSTILE = "<img src=x> Label the hour ticks";
function fixture() {
  const tickets = [ticket("WID-1", "widget", HOSTILE), ticket("WID-2", "widget", "Rename the sample panel"), ticket("GAD-3", "gadget", "Compare two sample exports"), ticket("GAD-4", "gadget", "Draw overlapping sample bars"), ticket("GAD-10", "gadget", "Keep an early sample start")];
  const sessions = [
    // 22 December: the worked day. Three sessions, one only possible, one inferred commit.
    run("WID-1", ict(22, "06:13"), ict(22, "06:50")), run("WID-1", ict(21, "22:00"), ict(22, "08:00")),
    run(null, ict(21, "09:00"), null, { mode: "manager", activity: [{ at: ict(22, "15:00"), evidence: "possible" }] }),
    // 18 December: a mixed row, an event-only row and two failures.
    run("GAD-3", ict(18, "14:15"), ict(18, "14:27"), { status: "failed", repo: "gadget", runtime: "codex" }), run("WID-2", ict(18, "11:20"), ict(18, "11:35"), { status: "failed" }),
    // 16 December: overlaps, day edges, an open run and a run that only started earlier.
    run("GAD-4", ict(16, "09:00"), ict(16, "11:00")), run("GAD-4", ict(16, "09:00"), ict(16, "10:30"), { runtime: "codex" }), run("GAD-4", ict(16, "09:00"), ict(17, "02:00"), { status: "partial", runtime: "claudecode" }),
    run("WID-1", ict(16, "00:00"), ict(16, "01:00")), run("WID-1", ict(16, "01:00"), ict(16, "02:00")),
    run("GAD-10", ict(14, "21:30"), ict(16, "07:10")),
    // 13 December: PA closed the record a day later, so nobody knows when the run ended.
    run("WID-2", ict(13, "10:00"), null, { status: "partial", end: { kind: "administrative", settledAt: ict(14, "09:00"), by: "registry-sweep" }, activity: [{ at: ict(13, "10:20"), evidence: "recorded" }, { at: ict(13, "10:30"), evidence: "request" }] }),
  ];
  const commits = [
    commit("WID-1", ict(22, "06:30"), { association: "inferred" }), commit("GAD-3", ict(18, "14:20"), { repo: "gadget" }),
    commit("GAD-4", ict(16, "09:30")), commit("GAD-4", ict(16, "09:30"), { association: "inferred" }), commit("WID-1", ict(16, "00:00")), commit("WID-1", ict(16, "23:59")),
    // New York clock changes.
    commit("WID-2", "2026-03-08T03:00:00-04:00"), commit("WID-2", "2026-11-01T01:30:00-04:00"), commit("WID-2", "2026-11-01T01:30:00-05:00"),
  ];
  const events = [event("WID-1", ict(18, "10:00"), "status changed"), event("WID-1", ict(18, "11:00"), "report attached"), event("WID-1", ict(18, "12:00"), "approval revoked"), event("GAD-3", ict(18, "14:45"), "report attached", { observedAt: ict(18, "15:10") })];
  // 10 December: a dense day with 11 tickets, 85 sessions and 47 commits.
  const outcomes = ["success", "success", "partial", "success", "failed", "success", "running"], teams = ["builder", "reviewer", "analyst"], runtimes = ["pi", "codex", "claudecode"];
  for (let i = 0; i < 11; i++) tickets.push(ticket(`DEN-${i + 1}`, i % 2 ? "gadget" : "widget", `Invented dense ticket ${i + 1}`));
  const at = minute => new Date(Date.parse(ict(10, "00:00")) + minute * 60_000).toISOString();
  for (let i = 0; i < 85; i++) {
    const status = outcomes[i % 7], start = i < 7 ? -300 + i * 20 : i * 13;
    sessions.push(run(i % 8 === 7 ? null : `DEN-${i % 11 + 1}`, at(start), status === "running" ? null : at(Math.max(start, 0) + 20 + i % 5 * 25), { status, team: teams[i % 3], runtime: runtimes[i % 3], activity: status === "running" ? [{ at: at(Math.max(start, 0) + 5), evidence: "recorded" }] : [] }));
  }
  for (let i = 0; i < 47; i++) commits.push(commit(i % 12 === 11 ? null : `DEN-${i % 11 + 1}`, at(30 + i * 27), i % 12 !== 11 && i % 2 ? { association: "inferred" } : {}));
  return { tickets, sessions, commits, events };
}

// ---- Browser checks ----

async function browserChecks([playwright, executablePath, folder]) {
  const { chromium } = await import(playwright);
  const records = fixture(), selections = [];
  let delay = 0, gaps = {};
  const activity = async ({ day, filters }) => {
    selections.push({ date: day.date, timezone: day.timezone, ...filters });
    const wait = delay; delay = 0;
    await new Promise(done => setTimeout(done, wait));
    // The invented observation ended at 17:35 on 22 December.
    const observed = resolveLocalDay({ date: day.date, timezone: day.timezone, now: new Date(NOW) });
    return buildDayView({ day: observed.ok ? observed.day : day, records, coverage: covered(NOW, gaps), filters });
  };
  const servers = [await startSessionDashboard({ port: 0, activity }), await startSessionDashboard({ port: 0, activity })];
  const [origin, other] = servers.map(server => `http://127.0.0.1:${server.address().port}`);
  const browser = await chromium.launch({ executablePath }), errors = [];
  const shot = (page, name, options = {}) => folder ? page.screenshot({ path: join(folder, `${name}.png`), fullPage: true, ...options }) : undefined;
  async function open(options = {}, { url = origin, script } = {}) {
    const context = await browser.newContext({ timezoneId: VIETNAM, viewport: { width: 1280, height: 900 }, ...options });
    if (script) await context.addInitScript(script);
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error" && !message.location().url.endsWith("/favicon.ico")) errors.push(`${message.text()} ${message.location().url}`); });
    await page.goto(`${url}/activity`);
    return page;
  }
  const ready = page => page.waitForFunction(() => !document.querySelector("#results").hasAttribute("aria-busy") && !document.querySelector("#status").textContent.startsWith("Loading"));
  const setDate = async (page, date) => { await page.fill("#date", date); await ready(page); };
  const moreFilters = async page => { if (await page.locator("#refine").isHidden()) await page.click("#more"); };
  const select = async (page, key, value) => { if (key !== "project") await moreFilters(page); await page.selectOption(`#filter-${key}`, value); await ready(page); };
  const total = (page, name) => page.locator(`[data-total=${name}]`).innerText().then(value => value.replace(/\s+/g, " "));
  const rowIds = page => page.locator("#rows [data-row]").evaluateAll(rows => rows.map(row => row.dataset.row));
  const attentionIds = page => page.locator("#attention [data-session]").evaluateAll(rows => rows.map(row => row.dataset.session));
  const press = (page, group, name) => page.locator(group).getByRole("button", { name, exact: true }).click();
  const fits = async (page, name) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `${name} scrolls sideways`);

  /** The approved layout: side by side on a desktop, stacked on a narrow screen. */
  async function layoutChecks(page, name) {
    const boxes = await page.evaluate(() => {
      const box = selector => { const { left, right, top, bottom, width, height } = document.querySelector(selector).getBoundingClientRect(); return { left, right, top, bottom, width, height }; };
      const issue = "#attention li ", row = "#rows [data-row] ";
      return { aside: box("aside"), controls: ["#date", "#zone", "#filter-project", "#more", "#clear"].map(box), stats: [...document.querySelectorAll("#totals .stat")].map((_, index) => box(`#totals .stat:nth-child(${index + 1})`)),
        issue: [".links", ".result", ".timing", ".words"].map(part => box(issue + part)), subject: box(row + ".subject"), timeline: box(row + ".timeline"), rails: [2, 3].map(index => box(`${row}.timeline > :nth-child(${index * 2})`)), counts: box(row + ".counts"), head: box(row + ".work-head") };
    });
    const { aside, controls, stats, issue, subject, timeline, rails, counts, head } = boxes;
    const columns = items => items.every((item, index) => !index || item.left >= items[index - 1].right - 1) && Math.max(...items.map(item => item.top)) < Math.min(...items.map(item => item.bottom));
    assert.equal(stats.length, 4);
    assert.equal(rails[0].left, rails[1].left, `${name}: both tracks share one scale`);
    assert.equal(rails[0].width, rails[1].width);
    if (name === "desktop") {
      assert.equal(aside.width, 234);
      for (const [part, items] of Object.entries({ controls, stats, issue, row: [subject, timeline, counts] })) assert.ok(columns(items), `${part} is not one row: ${JSON.stringify(items)}`);
      assert.ok(stats[0].height <= 90 && issue[3].bottom - issue[3].top <= 48 && head.height <= 145, `not compact: ${JSON.stringify([stats[0], issue[3], head])}`);
      assert.ok(timeline.bottom <= 900, `the first timeline ends at ${timeline.bottom}`);
    } else {
      assert.ok(columns(stats.slice(0, 3)) && stats[3].top >= stats[0].bottom);
      assert.ok(counts.top >= subject.bottom && timeline.top >= counts.bottom, "a narrow row is stacked");
      assert.ok(rails[0].width > 200, `the narrow track is ${rails[0].width} px`);
    }
  }

  try {
    // The worked day, then project X.
    const page = await open();
    await ready(page);
    assert.match(await page.locator("#zone-note").innerText(), /from this browser/);
    await setDate(page, "2026-12-22");
    assert.match(await page.locator("#day").innerText(), /Tue,? 22 Dec 2026 · Asia\/Ho_Chi_Minh · UTC\+07:00/);
    assert.match(await page.locator("#cutoff").innerText(), /up to 17:35/);
    assert.match(await total(page, "sessions"), /^Sessions 3 2 earlier · 1 possible$/);
    assert.match(await total(page, "commits"), /^Commits 1 1 inferred · 1 repo$/);
    assert.deepEqual(await rowIds(page), ["WID-1", "none"]);
    await shot(page, "worked-day");
    await select(page, "project", "widget");
    const xTotals = await page.locator("#totals").innerText(), reads = selections.length;
    assert.match(await total(page, "sessions"), /^Sessions 2 1 earlier · 0 possible$/);
    for (const name of ["Start time", "Ticket ID", "Severity"]) { await press(page, "#attention-sort", name); assert.deepEqual(await rowIds(page), ["WID-1"]); }
    await press(page, "#row-filter", "Needs attention");
    assert.deepEqual(await rowIds(page), []);
    await press(page, "#row-filter", "All");
    for (const name of ["First activity", "Ticket ID", "Project"]) await press(page, "#row-sort", name);
    await page.locator("[data-row=WID-1] button").click();
    const records22 = page.locator("[data-row=WID-1] [data-record]");
    assert.equal(await records22.count(), 3);
    const opened = (await page.locator("[data-row=WID-1]").innerText()).replace(/\s+/g, " ");
    assert.match(opened, /Started 06:13 ?Ended 06:50 .*37 min elapsed/);
    assert.match(opened, /Started earlier · 1 .*Started earlier, 21 Dec 22:00 ?Ended 08:00 .*10 h 0 min elapsed/);
    assert.equal(await page.locator("#totals").innerText(), xTotals);
    assert.equal(selections.length, reads, "list controls do not read again");
    assert.equal(await page.locator("main img").count(), 0, "titles stay text");

    // Time zones: UTC moves the 06:13 run to 21 December. The choice survives a reload.
    await page.selectOption("#zone", "UTC"); await ready(page);
    assert.equal(await page.inputValue("#date"), "2026-12-22");
    assert.equal(await page.inputValue("#filter-project"), "widget");
    assert.match(await total(page, "sessions"), /^Sessions 1 /);
    assert.doesNotMatch(await page.locator("#rows").innerText(), /23:13/);
    await setDate(page, "2026-12-21");
    assert.match(await page.locator("#rows").innerText(), /Started\s+23:13/);
    await page.reload(); await ready(page);
    assert.match(await page.locator("#zone-note").innerText(), /chosen here and saved/);
    await page.click("#automatic"); await ready(page);
    assert.match(await page.locator("#day").innerText(), /Asia\/Ho_Chi_Minh/);
    const elsewhere = await open({}, { url: other });
    await ready(elsewhere);
    assert.match(await elsewhere.locator("#zone-note").innerText(), /from this browser/);
    const unsaved = await open({}, { script: () => { Storage.prototype.setItem = () => { throw new Error("blocked"); }; } });
    await ready(unsaved);
    await unsaved.selectOption("#zone", "UTC"); await ready(unsaved);
    assert.match(await unsaved.locator("#zone-note").innerText(), /did not save the choice/);
    const lost = await open({}, { script: () => { const real = Intl.DateTimeFormat.prototype.resolvedOptions; Intl.DateTimeFormat.prototype.resolvedOptions = function () { return { ...real.call(this), timeZone: undefined }; }; } });
    const before = selections.length;
    await lost.getByText("Choose a time zone to load the day.").waitFor();
    assert.equal(selections.length, before);
    await lost.selectOption("#zone", VIETNAM); await ready(lost);
    assert.equal(selections.length, before + 1);
    // Reset while a refresh is pending. Neither that reply nor a retry
    // without a zone can restore the previous day.
    const requests = [];
    lost.on("request", request => { if (request.url().includes("/v2/activity?")) requests.push(request.url()); });
    const pending = lost.waitForRequest("**/v2/activity?*");
    const gate = Promise.withResolvers();
    await lost.route("**/v2/activity?*", async route => {
      await gate.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await lost.click("#refresh"); await pending;
      await lost.click("#automatic");
      await lost.getByText("Choose a time zone to load the day.").waitFor();
      assert.ok(await lost.locator("#results").isHidden());
    } finally { gate.resolve(); }
    await ready(lost);
    assert.equal(requests.length, 1);
    assert.equal(await lost.inputValue("#date"), "");
    for (const id of ["day", "cutoff", "coverage"]) assert.equal(await lost.locator("#" + id).textContent(), "");
    assert.ok(await lost.locator("#results").isHidden());
    await lost.selectOption("#zone", "UTC"); await ready(lost);
    assert.ok(await lost.locator("#results").isVisible());
    assert.match(await lost.locator("#day").innerText(), /UTC/);

    // A slow reply for the first choice never replaces the second one.
    await setDate(page, "2026-12-18");
    await page.evaluate(() => { window.seen = []; new MutationObserver(() => window.seen.push([...document.querySelectorAll("#rows [data-row]")].map(row => row.dataset.row).join())).observe(document.querySelector("#rows"), { childList: true }); });
    delay = 600;
    await moreFilters(page);
    await page.selectOption("#filter-ticket", "WID-2");
    await page.waitForTimeout(100);
    await page.selectOption("#filter-ticket", "GAD-3"); await ready(page);
    await page.waitForTimeout(700);
    assert.deepEqual([await page.inputValue("#filter-ticket"), await rowIds(page)], ["GAD-3", ["GAD-3"]]);
    assert.ok(!(await page.evaluate(() => window.seen)).includes("WID-2"), "the late reply was drawn");
    delay = 600;
    await page.selectOption("#zone", "UTC");
    await page.waitForTimeout(100);
    await page.click("#automatic"); await ready(page);
    assert.match(await page.locator("#day").innerText(), /Asia\/Ho_Chi_Minh/);

    // Attention under one ticket, then the mixed and event-only rows.
    assert.equal((await attentionIds(page)).length, 1);
    await press(page, "#row-filter", "Needs attention");
    assert.deepEqual([(await attentionIds(page)).length, await rowIds(page)], [1, ["GAD-3"]]);
    await press(page, "#row-filter", "All");
    await page.click("#clear"); await ready(page);
    assert.equal((await attentionIds(page)).length, 2);
    await page.locator("[data-row=GAD-3] button").click();
    await page.locator("[data-row=WID-1] button").click();
    const mixed = page.locator("[data-row=GAD-3]"), only = page.locator("[data-row=WID-1]");
    assert.deepEqual([await mixed.locator("[data-record]").count(), await mixed.locator(".bar-mark").count(), await mixed.locator(".pin").count()], [3, 1, 1]);
    assert.deepEqual([await only.locator("[data-record]").count(), await only.locator(".timeline").count()], [3, 0]);
    assert.match(await only.locator("[data-counts]").innerText(), /0 sessions\s+0 commits\s+3 ticket or delivery records/);
    await mixed.locator("[data-record^=event] summary").press("Enter");
    assert.match((await mixed.locator("[data-record^=event]").innerText()).replace(/\s+/g, " "), /Happened 14:45 UTC\+07:00 First recorded by PA 15:10 .* By builder /);
    await shot(page, "mixed-and-event-only");
    await select(page, "runtime", "codex");
    assert.deepEqual(await rowIds(page), ["GAD-3"]);
    assert.equal(await mixed.locator("[data-record]").count(), 1);
    assert.match(await total(page, "commits"), /^Commits — The session that made each commit is not recorded\.$/);
    await page.click("#clear"); await ready(page);
    assert.equal(await mixed.locator("[data-record]").count(), 3);

    // A record that PA closed later claims no end, no age and no open state.
    await setDate(page, "2026-12-13");
    assert.match(await page.locator("#attention").innerText(), /Unknown outcome[\s\S]*How or when it ended is not known\./);
    await page.locator("[data-row=WID-2] button").click();
    await page.locator("[data-row=WID-2] [data-record^=session] summary").press("Enter");
    const closedLater = (await page.locator("[data-row=WID-2]").innerText()).replace(/\s+/g, " ");
    assert.match(closedLater, /End time unknown/);
    assert.match(closedLater, /PA closed the record 14 Dec 09:00, recorded as partial\. Not counted in this day/);
    assert.match(closedLater, /Last progress on this day 10:20 · reported by the session Last request on this day 10:30 · a message to the session, not progress/);
    assert.doesNotMatch(closedLater, /recorded open|open at day end|since start/i);
    await shot(page, "closed-later");

    // Overlaps by keyboard only, on a desktop, at 360 px and at 200% zoom.
    for (const [name, options] of [["desktop", {}], ["360", { viewport: { width: 360, height: 740 } }], ["zoom-200", { viewport: { width: 640, height: 450 }, deviceScaleFactor: 2 }]]) {
      const narrow = await open(options);
      await ready(narrow); await setDate(narrow, "2026-12-16");
      const box = narrow.locator("[data-row=GAD-4]");
      await box.locator("button").focus();
      await narrow.keyboard.press("Enter");
      assert.equal(await narrow.evaluate(() => document.activeElement.closest("[data-row]")?.dataset.row), "GAD-4", "focus stays on the row");
      const reached = new Set();
      for (let i = 0; i < 5; i++) { await narrow.keyboard.press("Tab"); reached.add(await narrow.evaluate(() => document.activeElement.closest("[data-record]")?.dataset.record)); }
      assert.ok(!reached.has(undefined) && reached.size === 5, `${name}: reached ${[...reached]}`);
      await narrow.keyboard.press("Enter");
      const words = (await box.innerText()).replace(/\s+/g, " ");
      assert.match(words, /Later evidence: ended 17 Dec 02:00, recorded as partial/);
      assert.match(words, /Open at day end .*15 h 0 min since start/);
      assert.equal(await narrow.locator("[data-row]:not([data-row=GAD-4]) [aria-expanded=true]").count(), 0);
      const early = await narrow.locator("[data-row=GAD-10]").innerText();
      assert.match(early, /First activity 14 Dec 21:30/);
      await press(narrow, "#row-sort", "First activity");
      assert.deepEqual(await rowIds(narrow), ["GAD-10", "WID-1", "GAD-4"]);
      // Hour labels stay readable, stacked bars do not cover each other, and edge records exist.
      const layout = await box.evaluate(row => ({ hours: [...row.querySelectorAll(".hours span")].map(item => item.getBoundingClientRect()).map(({ left, right }) => ({ left, right })), bars: [...row.querySelectorAll(".bar-mark")].map(item => item.getBoundingClientRect().top), pins: [...row.querySelectorAll(".pin")].map(item => item.getBoundingClientRect().top) }));
      assert.equal(layout.hours.length, 9);
      for (const [index, hour] of layout.hours.entries()) if (index) assert.ok(hour.left > layout.hours[index - 1].right, `${name}: hour labels overlap`);
      assert.deepEqual([new Set(layout.bars).size, new Set(layout.pins).size], [3, 2]);
      assert.deepEqual(await narrow.locator("[data-row=WID-1] .pin").evaluateAll(pins => pins.map(pin => Number(pin.dataset.from))), [0, 1439 / 1440]);
      await fits(narrow, name);
      await shot(narrow, `overlaps-${name}`);
      await narrow.context().close();
    }

    // New York clock changes: measured positions, not only the numbers sent.
    const york = await open({ timezoneId: NEW_YORK });
    await ready(york);
    const position = (selector, index = 0) => york.locator(`[data-row=WID-2] ${selector}`).nth(index).evaluate(item => { const own = item.getBoundingClientRect(), track = item.parentElement.getBoundingClientRect(); return ((own.left + own.right) / 2 - track.left) / track.width; });
    const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.004, `${actual} is not ${expected}`);
    await setDate(york, "2026-03-08");
    near(await position("[data-tick='03:00']"), 2 / 23); near(await position(".pin"), 2 / 23);
    await setDate(york, "2026-11-01");
    near(await position("[data-tick='03:00']"), 4 / 25); near(await position(".pin"), 1.5 / 25); near(await position(".pin", 1), 2.5 / 25);
    await york.locator("[data-row=WID-2] button").click();
    const autumn = await york.locator("#rows").innerText();
    assert.match(autumn, /01:30 UTC-04:00/); assert.match(autumn, /01:30 UTC-05:00/);
    assert.match(await york.locator("#clock-change").innerText(), /25 hours\. 01:00 occurs twice/);
    await shot(york, "new-york-autumn");

    // The dense day, wide and narrow.
    for (const [name, viewport] of [["desktop", { width: 1280, height: 900 }], ["360", { width: 360, height: 740 }]]) {
      const dense = await open({ viewport });
      await ready(dense);
      const started = performance.now();
      await setDate(dense, "2026-12-10");
      console.log(`Dense day (${name}): ${Math.round(performance.now() - started)} ms from choice to drawing`);
      assert.match(await total(dense, "tickets"), /^Tickets 11 /); assert.match(await total(dense, "sessions"), /^Sessions 85 /); assert.match(await total(dense, "commits"), /^Commits 47 /);
      await dense.evaluate(() => scrollTo(0, 0));
      await shot(dense, `dense-${name}-fold`, { fullPage: false });
      await layoutChecks(dense, name);
      const more = dense.locator("#attention-more");
      assert.deepEqual([(await attentionIds(dense)).length, await more.getAttribute("aria-expanded"), await more.innerText()], [3, "false", "Show all 36 sessions ↓"]);
      assert.equal(await dense.locator("#attention-count").innerText(), "36");
      await more.focus(); await dense.keyboard.press("Enter");
      assert.deepEqual([(await attentionIds(dense)).length, await more.getAttribute("aria-expanded")], [36, "true"]);
      const ids = await attentionIds(dense), rows = await rowIds(dense);
      assert.equal(new Set(ids).size, ids.length);
      await press(dense, "#attention-sort", "Start time");
      assert.notDeepEqual(await attentionIds(dense), ids);
      assert.deepEqual([[...await attentionIds(dense)].sort(), await rowIds(dense)], [[...ids].sort(), rows]);
      for (const button of await dense.locator("#rows [data-row] [aria-expanded]").all()) await button.press("Enter");
      assert.equal(await dense.locator("#rows [data-record^=session]").count(), 85);
      assert.equal(await dense.locator("#rows [data-record^=commit]").count(), 47);
      await fits(dense, `dense ${name}`);
      for (const button of await dense.locator("#rows [data-row] [aria-expanded]").all()) await button.press("Enter");
      await more.press("Enter");
      assert.equal((await attentionIds(dense)).length, 3);
      await dense.evaluate(() => scrollTo(0, 0));
      await shot(dense, `dense-${name}`);
      // A ticket in the attention list opens its own row by keyboard.
      const link = dense.locator("#attention li").first().getByRole("button"), target = await link.innerText();
      await link.focus(); await dense.keyboard.press("Enter");
      assert.deepEqual(await dense.evaluate(() => [document.activeElement.closest("[data-row]")?.dataset.row, document.activeElement.getAttribute("aria-expanded")]), [target, "true"]);
      await shot(dense, `dense-${name}-open`, { fullPage: false });
      if (name === "desktop") for (const width of [1100, 960, 810, 640, 320]) { await dense.setViewportSize({ width, height: 900 }); await fits(dense, `dense at ${width}`); }
      await dense.context().close();
    }

    // More filters: closed at first, opened by keyboard, and named on the button while closed.
    const filters = await open();
    await ready(filters); await setDate(filters, "2026-12-10");
    assert.ok(await filters.locator("#refine").isHidden() && await filters.locator("#filter-project").isVisible());
    await filters.locator("#more").focus(); await filters.keyboard.press("Enter");
    assert.deepEqual([await filters.locator("#more").getAttribute("aria-expanded"), await filters.locator("#refine select:visible").count()], ["true", 5]);
    await filters.keyboard.press("Tab"); // Clear is off without a filter, so the next stop is the first one.
    assert.equal(await filters.evaluate(() => document.activeElement.id), "filter-repo");
    await shot(filters, "filters-open", { fullPage: false });
    await select(filters, "team", "builder"); await select(filters, "runtime", "pi");
    await filters.locator("#more").press("Enter");
    assert.ok(await filters.locator("#refine").isHidden());
    assert.equal(await filters.locator("#more").innerText(), "Filters (2)");
    assert.notEqual(await filters.locator("#more").evaluate(item => getComputedStyle(item).backgroundColor), await filters.locator("#today").evaluate(item => getComputedStyle(item).backgroundColor));
    await filters.click("#clear"); await ready(filters);
    assert.deepEqual([await filters.locator("#more").innerText(), await filters.locator("#clear").isDisabled()], ["Filters", true]);

    // Project shortcuts come from the day itself, set the project filter, and can be undone.
    const shortcuts = filters.locator("#projects button");
    assert.deepEqual(await shortcuts.allInnerTexts(), ["gadget", "widget"]);
    await shortcuts.first().focus(); await filters.keyboard.press("Enter"); await ready(filters);
    assert.deepEqual([await filters.inputValue("#filter-project"), await shortcuts.first().getAttribute("aria-pressed"), await filters.evaluate(() => document.activeElement.dataset.project)], ["gadget", "true", "gadget"]);
    await shortcuts.first().click(); await ready(filters);
    assert.equal(await filters.inputValue("#filter-project"), "");
    await filters.click("#today"); await ready(filters);
    assert.ok(await filters.locator("#next").isDisabled(), "there is no day after today");
    await filters.context().close();

    // On a narrow screen the navigation opens from its button.
    const small = await open({ viewport: { width: 360, height: 740 } });
    await ready(small);
    assert.ok(await small.locator("#nav").isHidden());
    await small.locator("#menu").focus(); await small.keyboard.press("Enter");
    assert.ok(await small.locator("#nav").isVisible());
    await fits(small, "open navigation");
    await small.context().close();

    // The dark palette of the mockup.
    const dark = await open({ colorScheme: "dark" });
    await ready(dark); await setDate(dark, "2026-12-10");
    assert.equal(await dark.locator(".panel").last().evaluate(item => getComputedStyle(item).backgroundColor), "rgb(24, 46, 61)");
    await shot(dark, "dense-dark-fold", { fullPage: false });
    await dark.context().close();

    // A gap is never drawn as a clean zero.
    gaps = { registry: "registry-busy", git: "budget-time" };
    await setDate(page, "2026-12-18");
    assert.match(await total(page, "sessions"), /^Sessions At least 2 .*The registry was busy\.$/);
    await setDate(page, "2026-12-01");
    assert.match(await total(page, "sessions"), /^Sessions Unknown The registry was busy\.$/);
    await page.evaluate(() => scrollTo(0, 0));
    await shot(page, "partial-read", { fullPage: false });
    assert.match(await page.locator("#rows").innerText(), /No activity was found, but some sources are incomplete/);
    assert.match(await page.locator("#coverage").innerText(), /2 of 7 sources incomplete/);
    gaps = { "file-time": "file-history-unknown" };
    await setDate(page, "2026-12-02");
    await page.locator("#coverage summary").click();
    assert.match(await page.locator("#coverage").innerText(), /No file change was found, but later writes may have hidden one\./);
    gaps = {};

    // Two quick steps go two days back.
    await setDate(page, "2026-12-18");
    delay = 600;
    await page.click("#previous"); await page.click("#previous"); await ready(page);
    assert.equal(await page.inputValue("#date"), "2026-12-16");
    assert.match(await page.locator("#day").innerText(), /16 Dec 2026/);

    // Navigation, and a rejected date.
    await page.fill("#date", "2999-01-01");
    await page.getByText("That date is in the future").waitFor();
    assert.equal(await page.locator("#results").isVisible(), false);
    assert.equal(errors.length, 1, errors.join("\n")); errors.length = 0; // Only the rejected request.
    assert.equal(await page.locator("aside [aria-current=page]").innerText(), "Daily activity");
    await page.goto(origin);
    await page.locator("aside a[href='/activity']").click();
    await page.waitForURL("**/activity"); await ready(page);
    assert.deepEqual(errors, []);
    console.log(`Browser checks passed with ${selections.length} reads.`);
  } finally {
    await browser.close();
    for (const server of servers) server.close();
  }
}

// ---- Rehearsal with disposable PA records and Git ----

async function rehearse() {
  const { getDb, closeDb, appendRegistryEvent } = await core("registry/index.js");
  const { createDeploymentTaskSnapshot, writeDeploymentTaskSnapshot } = await core("deploy/task-snapshot.js");
  const { collectActivity } = await core("daily-activity/collect.js");
  const { ActivityBudget } = await core("daily-activity/budget.js");

  // A repository with one linked worktree on a ticket branch.
  const root = join(base, "widget"), worktree = join(base, "worktree");
  const git = (cwd, args, date) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: base, TZ: "UTC", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) } });
  const change = (cwd, subject, date) => git(cwd, ["commit", "-q", "--allow-empty", "-m", subject], date);
  mkdirSync(root);
  git(root, ["init", "-q", "-b", "develop"]);
  change(root, "Start the sample", ict(20, "09:00"));
  const baseSha = git(root, ["rev-parse", "HEAD"]).trim();
  git(root, ["worktree", "add", "-q", "-b", "feature/WID-1-sample", worktree]);
  change(root, "Unlinked sample change", ict(22, "00:00"));
  for (const [subject, time] of [["First sample step", "06:30"], ["Second sample step", "06:30"], ["Third sample step", "16:00"]]) change(worktree, subject, ict(22, time));
  change(worktree, "After the cutoff", ict(22, "18:00"));
  git(root, ["tag", "-a", "v1.0.0", "-m", "Sample"], ict(22, "16:30"));
  writeFileSync(join(config, "config.yaml"), JSON.stringify({ repos: { widget: { path: root, prefix: "WID" } } }));

  // About 110 MB: 4,000 older runs with long primers, then the rehearsed day.
  const started = performance.now(), db = getDb(), primer = "Invented primer text. ".repeat(1300);
  const addRun = db.prepare("INSERT INTO deployments (deployment_id, team, mode, runtime, status, started_at, completed_at, repo_root) VALUES (?, 'builder', 'implement', 'pi', 'success', ?, ?, ?)");
  const addEvent = db.prepare("INSERT INTO registry_events (deployment_id, team, event, timestamp, status, exit_code, primer) VALUES (?, 'builder', ?, ?, ?, ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < 4000; i++) {
      const id = `d-1${i.toString(16).padStart(5, "0")}`, from = Date.parse("2026-08-01T00:00:00Z") + i * 45 * 60_000, at = minutes => new Date(from + minutes * 60_000).toISOString();
      addRun.run(id, at(0), at(30), root); addEvent.run(id, "started", at(0), null, null, primer); addEvent.run(id, "completed", at(30), "success", 0, null);
    }
  })();
  const record = (id, name, at, fields = {}) => appendRegistryEvent({ team: "builder", mode: "implement", runtime: "pi", repo_root: root, deployment_id: id, event: name, timestamp: new Date(at).toISOString(), ...fields });
  const done = { status: "success", exit_code: 0, summary: "Sample finished" };
  record("d-a00001", "started", ict(22, "06:13"), { ticket_id: "WID-1", worktree_root: worktree }); record("d-a00001", "completed", ict(22, "07:00"), done);
  record("d-a00002", "started", ict(21, "22:00"), { ticket_id: "WID-1", worktree_root: worktree }); record("d-a00002", "completed", ict(22, "08:00"), done);
  record("d-a00003", "started", ict(22, "09:00")); record("d-a00003", "crashed", ict(22, "09:20"), { exit_code: 1, error: "Sample stopped" });
  record("d-a00004", "started", ict(22, "11:00"), { ticket_id: "WID-1", worktree_root: worktree });
  // Earlier runs without a real end: one changed a file on the day, one was closed by a sweep, one was silent.
  record("d-a00005", "started", ict(21, "09:00"));
  record("d-a00006", "started", ict(21, "10:00")); record("d-a00006", "completed", ict(22, "10:00"), { status: "partial", fallback: true, summary: "Resolved by pa registry sweep (fallback)" });
  record("d-a00007", "started", ict(21, "11:00"));
  closeDb();

  // Run folders: activity logs of about 0.5 MB, one task list and nested files.
  const usage = join(base, "usage"), deployments = join(usage, "deployments"), SECRET = "invented-private-text";
  const put = (path, content, time) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); if (time) utimesSync(path, new Date(time), new Date(time)); };
  const lines = rows => rows.map(row => `${JSON.stringify(row)}\n`).join("");
  const log = (id, from, to, extra = []) => put(join(deployments, id, "activity.jsonl"), lines([
    ...Array.from({ length: 1000 }, (_, i) => ({ deployId: id, timestamp: new Date(Date.parse(from) + (Date.parse(to) - Date.parse(from)) * i / 999).toISOString(), source: "pi", kind: i % 2 ? "tool_result" : "tool_use", body: `${SECRET} `.repeat(18) })),
    ...extra.map(([time, fields]) => ({ deployId: id, timestamp: new Date(time).toISOString(), source: "pi", kind: "text", body: SECRET, ...fields })),
  ]));
  log("d-a00001", ict(22, "06:14"), ict(22, "06:58")); log("d-a00002", ict(21, "22:01"), ict(22, "07:30")); log("d-a00003", ict(22, "09:01"), ict(22, "09:19"));
  log("d-a00004", ict(22, "11:01"), ict(22, "17:20"), [[ict(22, "17:30"), { partType: "user_prompt" }]]);
  for (const id of ["d-a00005", "d-a00006", "d-a00007"]) { log(id, ict(21, "11:01"), ict(21, "12:00")); put(join(deployments, id, "artifacts", "plans", `${SECRET}.md`), "Invented", ict(21, "12:00")); }
  put(join(deployments, "d-a00005", "artifacts", "reports", "late", `${SECRET}.html`), "Invented", ict(22, "15:00"));
  writeDeploymentTaskSnapshot(join(deployments, "d-a00002", "deployment-tasks.json"), createDeploymentTaskSnapshot({ deploymentId: "d-a00002", nextId: 2,
    tasks: [{ id: 1, order: 1, text: SECRET, status: "completed", dependencies: [], startedAt: new Date(ict(22, "07:00")).toISOString(), endedAt: new Date(ict(22, "07:50")).toISOString() }] }));

  // The ticket store: 3,500 files of 34 MB and an audit log of 62,000 lines and 44 MB.
  const tickets = join(usage, "tickets"), filler = `${SECRET} `.repeat(455);
  const writeTicket = (id, ...linkedBranches) => put(join(tickets, `WID-${id}.json`), JSON.stringify({ id: `WID-${id}`, project: "widget", title: `Rehearse sample ${id}`, status: "implementing", priority: "medium", type: "task", description: filler, comments: [], linkedBranches, linkedCommits: [] }));
  const link = (repo, branch, base) => ({ repo, branch, state: "materialized", baseSha: base, headSha: base, linkedAt: new Date(ict(22, "06:15")).toISOString() });
  for (let i = 1; i <= 3500; i++) writeTicket(i, ...(i === 1 ? [link("widget", "feature/WID-1-sample", baseSha)] : []));
  const entry = (id, action, time, changes) => ({ ticket_id: id, action, actor: "builder/team-manager", timestamp: new Date(time).toISOString(), changes });
  const branch = { repo: "widget", branch: "feature/WID-1-sample" }, today = [
    // One write with a companion entry, then a comment, a status change and an attached report.
    entry("WID-1", "branch_link_added", ict(22, "06:15"), { branch: [null, branch] }), entry("WID-1", "updated", ict(22, "06:15"), { linkedBranches: [[], [branch]] }),
    entry("WID-1", "commented", ict(22, "06:40"), { comment: [null, SECRET] }), entry("WID-1", "updated", ict(22, "07:01"), { status: ["implementing", "review-uat"] }),
    entry("WID-2", "attached", ict(22, "12:00"), { doc_ref: [null, { type: "report", path: `/${SECRET}.html` }] }),
    entry("WID-3", "commented", ict(22, "18:00"), { comment: [null, SECRET] }), // After the cutoff.
  ];
  const older = Array.from({ length: 62_000 - today.length }, (_, i) => entry(`WID-${i % 3500 + 1}`, "updated", Date.parse("2026-08-01T00:00:00Z") + i * 190_000, { description: [filler.slice(0, 300), filler.slice(0, 301)] }));
  put(join(tickets, "audit.jsonl"), lines([...older, ...today]));
  put(join(usage, "agent-teams", "requirements", "artifacts", "approvals", "WID-1", "decision-11111111-0000-4000-8000-000000000000.json"), JSON.stringify({ schemaVersion: "pa-document-approval/v1", decisionId: "decision-11111111-0000-4000-8000-000000000000", ticket: "WID-1", repository: { key: "widget", root }, decision: "approved", operation: "capture",
    scope: { content: true, publish: false, queue: false }, deploymentId: "d-a00001", recordedAt: new Date(ict(22, "06:45")).toISOString(), native: { requestRevision: 1 } }));

  // Everything under the PA home, to show that reading changes nothing.
  const listing = folder => readdirSync(folder, { recursive: true }).sort().map(name => { const { size, mtimeMs, ino } = lstatSync(join(folder, name)); return `${name} ${size} ${mtimeMs} ${ino}`; }).join("\n");
  let before = [listing(usage), listing(root)];
  const megabytes = path => Math.round(lstatSync(path).size / 1024 / 1024);
  console.log(`Built the disposable records in ${Math.round(performance.now() - started)} ms: registry ${megabytes(registryPath)} MB, ticket audit log ${megabytes(join(tickets, "audit.jsonl"))} MB and 62,000 lines, 3,500 ticket files of ${Math.round(lstatSync(join(tickets, "WID-1.json")).size * 3500 / 1024 / 1024)} MB`);

  let used, collectorMs;
  const collect = (day, filters) => {
    const budget = new ActivityBudget(), begin = performance.now(), { records, coverage } = collectActivity(day, budget);
    collectorMs = Math.round(performance.now() - begin);
    used = budget.used;
    return buildDayView({ day, filters, records, coverage });
  };
  const server = await startSessionDashboard({ port: 0, activity: async ({ day, filters }) => collect(resolveLocalDay({ date: day.date, timezone: day.timezone, now: new Date(NOW) }).day, filters) });
  try {
    const read = async extra => {
      const begin = performance.now();
      const response = await fetch(`http://127.0.0.1:${server.address().port}/v2/activity?date=2026-12-22&timezone=${VIETNAM}${extra ?? ""}`, { headers: { "X-PPA-Sessions": "1" } });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      return { ms: Math.round(performance.now() - begin), collectorMs, body, view: JSON.parse(body) };
    };
    const cold = await read(), warm = [await read(), await read(), await read()];
    const { totals, rows, omitted, attention, sessions, events, coverage } = cold.view, clock = item => item.at.time.slice(0, 5);
    const hosted = { state: "partial", reasons: ["hosted-facts-unavailable"] };
    assert.deepEqual(coverage.filter(source => source.state !== "complete").map(({ source, state, reasons }) => ({ source, state, reasons })), [{ source: "delivery", ...hosted }]);
    // d-a00005 is only possible, d-a00006 was closed by PA, and nothing dates d-a00007 to this day.
    assert.deepEqual(sessions.map(item => [item.id, clock(item.lastActivity), item.lastActivity.evidence, item.lastRequest?.time.slice(0, 5)]), [
      ["d-a00005", "15:00", "possible", undefined], ["d-a00002", "07:50", "recorded", undefined], ["d-a00001", "06:58", "recorded", undefined], ["d-a00003", "09:19", "recorded", undefined], ["d-a00004", "17:20", "recorded", "17:30"]]);
    assert.deepEqual(totals.sessions.count, { state: "known", value: 5 });
    assert.deepEqual(totals.commits, { count: { state: "known", value: 4 }, inferred: 3 });
    assert.deepEqual(totals.tickets, { ...hosted, value: 2 });
    assert.deepEqual([totals.sessions.earlier, totals.sessions.possible, omitted.endUnknown], [2, 1, 1]);
    assert.deepEqual(events.map(item => [item.ticketId, item.action, item.occurred.time.slice(0, 5)]), [["WID-1", "branch linked", "06:15"], ["WID-1", "comment added", "06:40"], ["WID-1", "approval recorded", "06:45"], ["WID-1", "status changed", "07:01"], ["WID-2", "document attached", "12:00"], [null, "local tag created", "16:30"]]);
    assert.deepEqual(rows.map(row => [row.ticketId, row.sessions.ids.length, row.commits.keys.length]), [["WID-1", 3, 3], ["WID-2", 0, 0], [null, 2, 1]]);
    assert.deepEqual(attention.map(item => [item.sessionId, item.reason]), [["d-a00003", "crashed"], ["d-a00005", "possible-activity"], ["d-a00004", "long-running"]]);
    assert.ok(!cold.body.includes(base) && !cold.body.includes(SECRET), "no private path or text is served");
    const stable = ({ view }) => JSON.stringify({ ...view, coverage: null });
    for (const again of warm) assert.equal(stable(again), stable(cold), "a repeated read gives the same day");
    const project = (await read("&project=widget")).view.totals;
    assert.deepEqual([project.sessions.count.value, project.commits.count.value], [3, 3]);
    assert.deepEqual([listing(usage), listing(root)], before, "reading changed a file");
    console.log(`Reconciled: 5 sessions (2 earlier, 1 only possible), 4 commits (3 inferred), 6 ticket and delivery records, 2 tickets and the No ticket group. Read ${Math.round(used.bytes / 1024 / 1024)} MB and ${used.records} records. No file changed.`);
    const times = item => `${item.ms} ms (collector ${item.collectorMs} ms)`;
    console.log(`Cold: ${times(cold)}. Warm: ${warm.map(times).join(", ")}. The operating system may already have cached the files for the cold read.`);

    // Scale: eight more repositories with 40,000 commits, two worktrees each, and 47 commits on the day in total.
    const repos = { widget: { path: root, prefix: "WID" } }, shared = 4990, scaleRoots = [];
    for (let r = 0; r < 8; r++) {
      const name = `scale-${r + 1}`, path = join(base, name), branch = `feature/WID-${100 + r}-scale`, own = r < 3 ? 6 : 5;
      mkdirSync(path);
      git(path, ["init", "-q", "-b", "develop"]);
      // Shared history first, then older work on a second branch, then the day's work.
      const entry = (ref, at, subject, from) => `commit refs/heads/${ref}\ncommitter Fixture <fixture@example.invalid> ${at} +0700\ndata ${subject.length}\n${subject}\n${from ? `from refs/heads/${from}\n` : ""}\n`;
      const start = Date.parse(ict(22, "00:00")) / 1000, first = start - (shared + 10) * 1800;
      const stream = [...Array.from({ length: shared }, (_, i) => entry("develop", first + i * 1800, `Sample ${name} ${i}`)),
        ...Array.from({ length: 10 - own }, (_, i) => entry("older", start - 7200 + i, `Older ${name} ${i}`, i ? undefined : "develop")),
        `reset refs/heads/${branch}\nfrom refs/heads/develop\n\n`].join("");
      execFileSync("git", ["fast-import", "--quiet"], { cwd: path, input: stream, env: { PATH: process.env.PATH, HOME: base } });
      git(path, ["worktree", "add", "-q", join(base, `${name}-one`), branch]);
      // Only a commit made on the branch is in the branch's own log, which an inferred ticket needs.
      for (let i = 0; i < own; i++) change(join(base, `${name}-one`), `Scale ${name} ${i}`, new Date((start + 8 * 3600 + i * 1200) * 1000).toISOString());
      git(path, ["worktree", "add", "-q", "--detach", join(base, `${name}-two`), branch]);
      writeTicket(100 + r, link(name, branch, git(path, ["rev-parse", "develop"]).trim()));
      repos[name] = { path, prefix: `SC${r}` };
      scaleRoots.push(path);
    }
    writeFileSync(join(config, "config.yaml"), JSON.stringify({ repos }));
    const everything = () => [usage, root, ...scaleRoots].map(listing);
    before = everything();
    const large = [await read(), await read(), await read()], { view } = large[0];
    assert.deepEqual(view.coverage.filter(source => source.state !== "complete").map(({ source, state, reasons }) => ({ source, state, reasons })), [{ source: "delivery", ...hosted }], "every source stays inside its limits");
    assert.deepEqual(view.totals.commits, { count: { state: "known", value: 47 }, inferred: 46 });
    assert.deepEqual([view.rows.length, view.totals.sessions.count.value], [11, 5]);
    for (const again of large) assert.equal(stable(again), stable(large[0]));
    assert.deepEqual(everything(), before, "reading changed a file");
    const distinct = scaleRoots.reduce((sum, path) => sum + Number(git(path, ["rev-list", "--count", "--all"])), 0);
    assert.equal(distinct, 40_000);
    console.log(`Scale: 8 more repositories, ${distinct} commits, 16 worktrees, 47 commits on the day (46 inferred). Read ${Math.round(used.bytes / 1024 / 1024)} MB and ${used.records} records. Every source complete. No file changed.`);
    console.log(`Scale cold: ${times(large[0])}. Warm: ${large.slice(1).map(times).join(", ")}.`);

    // These earlier runs belong to the day only because their logs prove progress.
    for (let i = 0; i < 80; i++) {
      const id = `d-b${i.toString(16).padStart(5, "0")}`;
      record(id, "started", ict(21, "21:00"));
      log(id, ict(22, "09:00"), ict(22, "10:00"));
    }
    closeDb();
    before = everything();
    const dense = await read();
    assert.deepEqual(dense.view.coverage.filter(source => source.state !== "complete").map(({ source, state, reasons }) => ({ source, state, reasons })), [{ source: "delivery", ...hosted }]);
    assert.deepEqual(dense.view.totals.sessions.count, { state: "known", value: 85 });
    assert.equal(dense.view.sessions.filter(run => run.id.startsWith("d-b") && run.lastActivity?.evidence === "recorded").length, 80);
    assert.deepEqual(everything(), before, "reading changed a file");
    console.log(`Dense logs: 85 sessions, ${used.records} records, ${times(dense)}. No file changed.`);
  } finally { server.close(); }
}

try {
  if (process.argv[2] === "--rehearse") await rehearse();
  else await browserChecks(process.argv.slice(2));
} finally { rmSync(base, { recursive: true, force: true }); }
