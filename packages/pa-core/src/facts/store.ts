import {
  closeSync,
  openSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getAiUsageDir } from "../paths.js";
import { missing, schemaVersion, sectionNames, validDay, type Facts } from "./model.js";

export function openStore() {
  let dir = getAiUsageDir();
  if (!lstatSync(dir).isDirectory()) throw Error();
  for (const part of ["statistics", "daily-facts"]) {
    dir = join(dir, part);
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (!lstatSync(dir).isDirectory()) throw Error();
  }
  function dates() {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json") && validDay(f.slice(0, -5)))
      .map((f) => f.slice(0, -5))
      .sort();
  }
  function read(date: string): Facts | undefined {
    if (!validDay(date)) throw Error();
    const path = join(dir, date + ".json");
    try {
      if (!lstatSync(path).isFile()) throw Error();
    } catch (e) {
      if (missing(e)) return undefined;
      throw e;
    }
    const f = JSON.parse(readFileSync(path, "utf8"));
    if (
      f.schemaVersion !== schemaVersion ||
      f.date !== date ||
      !sectionNames.every(
        (n) =>
          f.sections?.[n]?.kind === (["disk", "layout"].includes(n) ? "snapshot" : "history") &&
          ["ok", "partial", "unavailable", "not-measured"].includes(f.sections[n].status),
      )
    )
      throw Error();
    return f;
  }
  function save(name: string, text: string) {
    if (name !== "dashboard.html" && !(name.endsWith(".json") && validDay(name.slice(0, -5)))) throw Error();
    const tmp = join(dir, `.${randomUUID()}.tmp`);
    const fd = openSync(tmp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, text);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, join(dir, name));
    } finally {
      try {
        unlinkSync(tmp);
      } catch (e) {
        if (!missing(e)) throw e;
      }
    }
  }
  return { dates, read, save };
}
