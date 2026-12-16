import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readDashboardFacts } from "../facts/dashboard-read.js";
import { schemaVersion, timezone } from "../facts/model.js";

test("read-only ICT history and bounded section recovery", (t) => {
  const base = mkdtempSync(join(tmpdir(), "dashboard-facts-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const read = (date?: string) =>
    JSON.parse(JSON.stringify(readDashboardFacts(date, base)));
  const dir = join(base, "statistics", "daily-facts");
  assert.deepEqual(read().dates, []);
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 121; i++)
    writeFileSync(
      join(
        dir,
        new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10) + ".json",
      ),
      "bad",
    );
  const date = "2026-05-01",
    file = join(dir, date + ".json");
  symlinkSync(file, join(dir, "2026-05-02.json"));
  const dates = read().dates;
  assert.equal(dates?.length, 120);
  assert.equal(dates?.[0], date);
  assert.ok(read("2026-05-02").error);
  const duplicates = Array.from({ length: 21 }, (_, i) => ({
    locations: Array.from({ length: 9 }, (_, j) =>
      i === 20 && !j ? "beta/a" : "alpha/" + j,
    ),
  }));
  const record = {
    schemaVersion,
    timezone,
    date,
    sections: {
      layout: {
        kind: "snapshot",
        status: "ok",
        data: { roots: [{ duplicates, undocumented: [] }] },
      },
    },
  };
  writeFileSync(file, JSON.stringify(record));
  const day = JSON.parse(JSON.stringify(readDashboardFacts(date, base)));
  assert.equal(day.sections.length, 6);
  assert.equal(day.sections[0].status, "unavailable");
  const result = day.sections[5].duplicates;
  assert.equal(result.total, 21);
  assert.equal(result.groups.length, 20);
  assert.equal(result.groups[0].crossRoot, true);
  assert.equal(result.groups[0].paths.length, 8);
  truncateSync(file, 64 * 1024 * 1024 + 1);
  assert.match(read(date).error ?? "", /64 MiB/);
});
