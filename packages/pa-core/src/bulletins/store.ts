import { closeSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { openArtifactDirectory, readArtifactFileAt } from "../artifacts/manifest.js";
import { resolve } from "node:path";
import { getBulletinsDir } from "../paths.js";
import { nowUtc } from "../time.js";
import { parseBulletin, serializeBulletin } from "./types.js";
import type { Bulletin, BulletinBlock } from "./types.js";

// Ported from PA bulletins/store.ts at frozen PA source on 2026-04-26; locking is delegated to adapter/CLI call sites for now.

export class BulletinStore {
  private readonly activeDir: string;
  private readonly resolvedDir: string;
  private readonly counterPath: string;

  constructor(baseDir = getBulletinsDir(), initialize = true) {
    this.activeDir = resolve(baseDir, "active");
    this.resolvedDir = resolve(baseDir, "resolved");
    this.counterPath = resolve(baseDir, "counter.json");
    if (initialize) {
      mkdirSync(this.activeDir, { recursive: true });
      mkdirSync(this.resolvedDir, { recursive: true });
    }
  }

  readActive(): Bulletin[] {
    if (!existsSync(this.activeDir)) return [];
    return readdirSync(this.activeDir)
      .filter((file) => file.endsWith(".md"))
      .map((file) => parseBulletin(readFileSync(resolve(this.activeDir, file), "utf-8"), file))
      .filter((bulletin): bulletin is Bulletin => !!bulletin);
  }

  create(opts: { title: string; block: BulletinBlock; except?: string[]; body: string }): Bulletin {
    const id = this.allocateId();
    const created = nowUtc();
    const filename = `${created.slice(0, 10)}-${slugify(opts.title)}.md`;
    const bulletin = {
      id,
      title: opts.title,
      status: "active" as const,
      block: opts.block,
      except: opts.except ?? [],
      created,
      body: opts.body,
    };
    writeFileSync(resolve(this.activeDir, filename), serializeBulletin(bulletin));
    return { ...bulletin, filename };
  }

  resolve(id: string): boolean {
    for (const file of existsSync(this.activeDir) ? readdirSync(this.activeDir).filter((name) => name.endsWith(".md")) : []) {
      const source = resolve(this.activeDir, file);
      const bulletin = parseBulletin(readFileSync(source, "utf-8"), file);
      if (bulletin?.id !== id) continue;
      writeFileSync(source, serializeBulletin({ ...bulletin, status: "resolved" }));
      renameSync(source, resolve(this.resolvedDir, file));
      return true;
    }
    return false;
  }

  private allocateId(): string {
    const counter = existsSync(this.counterPath) ? (JSON.parse(readFileSync(this.counterPath, "utf-8")) as { next?: number }) : {};
    const next = counter.next ?? 1;
    writeFileSync(this.counterPath, JSON.stringify({ next: next + 1 }, null, 2));
    return `B-${String(next).padStart(3, "0")}`;
  }
}

/** Non-creating, bounded inspection for callers that must distinguish clear
 * from unavailable. Keep the legacy store/list and guard contracts unchanged. */
export function readActiveBulletinsStrict(baseDir = getBulletinsDir()): Bulletin[] {
  const directory = resolve(baseDir, "active"), fd = openArtifactDirectory(directory, "ARTIFACT_STALE"), anchor = `/proc/self/fd/${fd}`;
  const files = () => readdirSync(anchor).filter(file => file.endsWith(".md")).sort();
  const teams = (names: unknown): names is string[] => Array.isArray(names) && names.length <= 128
    && names.every(team => typeof team === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(team));
  try {
    const before = files();
    if (before.length > 256) throw new Error("Active bulletin scope unavailable");
    const active: Bulletin[] = [], seen = new Set<string>();
    for (const file of before) {
      const bytes = readArtifactFileAt(fd, file, 65_536, "ARTIFACT_STALE");
      const row = parseBulletin(new TextDecoder("utf-8", { fatal: true }).decode(bytes), file);
      if (!row || row.status !== "active" || !/^B-\d{1,12}$/.test(row.id) || seen.has(row.id)
        || typeof row.title !== "string" || !row.title.trim() || row.title.length > 512
        || !(row.block === "all" || teams(row.block)) || !teams(row.except)) throw new Error("Active bulletin record unavailable");
      seen.add(row.id); active.push(row);
    }
    if (realpathSync(anchor) !== directory || JSON.stringify(files()) !== JSON.stringify(before)) throw new Error("Active bulletin scope changed");
    return active;
  } finally { closeSync(fd); }
}

function slugify(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "bulletin";
}
