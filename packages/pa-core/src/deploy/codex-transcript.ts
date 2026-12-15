import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDeploymentDir } from "../paths.js";
import type { DeploymentStatus } from "../types.js";

// The thread pointer is a lookup hint only. Do not print a transcript based
// solely on a matching filename, scan arbitrary roots or read conversation text.
export function codexTranscript(row: DeploymentStatus, home = process.env.CODEX_HOME || join(homedir(), ".codex")): string | undefined {
  if (row.runtime !== "codex" || !row.repo || !/^d-[0-9a-f]{6}$/.test(row.deploy_id)) return;
  try {
    const pointer = join(getDeploymentDir(row.deploy_id), "session-id-codex.txt");
    const stat = lstatSync(pointer);
    if (!stat.isFile() || stat.size > 128 || realpathSync(pointer) !== pointer) return;
    const id = readFileSync(pointer, "utf8").trim();
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) return;
    const start = Date.parse(row.started_at);
    const root = realpathSync(join(home, "sessions"));
    if (/\p{Cc}/u.test(root)) return;
    let match: string | undefined;
    let remaining = 4096;
    // The directory is in the runtime's local time, which may differ from PA's.
    for (const offset of [0, -1, 1]) {
      const date = new Date(start + offset * 86400000).toISOString().slice(0, 10);
      const day = join(root, ...date.split("-"));
      let entries;
      try {
        if (realpathSync(day) !== day) return;
        entries = opendirSync(day);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        return;
      }
      try {
        for (let entry; (entry = entries.readSync());) {
          if (--remaining < 0) return;
          if (!entry.isFile() || !entry.name.endsWith("-" + id + ".jsonl") ||
              !/^rollout-[0-9T-]+-[a-f0-9-]+\.jsonl$/.test(entry.name)) continue;
          if (match) return;
          const file = join(day, entry.name);
          const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const info = fstatSync(fd);
            if (!info.isFile() || info.nlink !== 1) return;
            const buffer = Buffer.alloc(512 * 1024);
            const bytes = readSync(fd, buffer);
            const end = buffer.subarray(0, bytes).indexOf(10);
            if (end < 0) return;
            const meta = JSON.parse(buffer.toString("utf8", 0, end));
            const time = Date.parse(meta.timestamp);
            if (meta.type !== "session_meta" || meta.payload?.id !== id || meta.payload.cwd !== row.repo ||
                !Number.isFinite(time) || time < start - 1000 || time > Date.parse(row.completed_at ?? new Date().toISOString()) + 1000) return;
            match = file;
          } finally { closeSync(fd); }
        }
      } finally { entries.closeSync(); }
    }
    return match;
  } catch { return; }
}
