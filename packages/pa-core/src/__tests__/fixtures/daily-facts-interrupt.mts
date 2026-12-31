import { createRequire, syncBuiltinESMExports } from "node:module";
import { verifyDailyFactsChild, verifyFixturePaths } from "../../../../../scripts/dev/daily-facts-isolated.mjs";

verifyDailyFactsChild();
const [root, phase] = process.argv.slice(2);
verifyFixturePaths({ root });
const { withCompactWriter } = await import("../../facts/compact-store.js");

const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const original = fs.fsyncSync;
const boundary = phase === "before-rename" ? 7 : phase === "after-rename" ? 8 : 11;
let seen = 0;
fs.fsyncSync = fd => {
  seen++;
  if (phase !== "after-sync" && seen === boundary) process.kill(process.pid, "SIGKILL");
  original(fd);
  if (phase === "after-sync" && seen === boundary) process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();
const date = "2026-12-26";
const now = Date.parse("2026-12-27T10:00:00.000Z");
await withCompactWriter(() => root!, writer => writer.publish(date, now, null, {
  version: 1, date, timezone: "Asia/Ho_Chi_Minh", observedAt: new Date(now).toISOString(),
  coverage: { tickets: "complete", deployments: "complete" }, tickets: [], deployments: [],
}));
throw Error("Writer was not interrupted at the expected boundary");
