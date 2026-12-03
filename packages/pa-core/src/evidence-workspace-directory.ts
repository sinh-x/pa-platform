import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isExactWorkspacePath } from "./evidence-workspace-config.js";

export const containsWorkspacePath = (base: string, path: string) => base === "/" || base === path || path.startsWith(`${base}/`);
const overlaps = (a: string, b: string) => containsWorkspacePath(a, b) || containsWorkspacePath(b, a);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
export class WorkspaceDirectoryError extends Error {
  constructor(readonly reason: "destination" | "overlap" | "legacy" | "legacy-unknown") { super(reason); }
}
const refuse = (reason: WorkspaceDirectoryError["reason"]): never => { throw new WorkspaceDirectoryError(reason); };

/** Inspect presence only, including dangling links; never open the marker. */
export function observeLegacyWorkspaceMarker(root: string): string {
  try {
    const local = join(root, ".local");
    let stat;
    try { stat = lstatSync(local, { bigint: true }); }
    catch (error) { if (missing(error)) return "no-parent"; throw error; }
    if (!stat.isDirectory() || realpathSync(local) !== local || !(stat.mode & 0o111n)) return refuse("legacy-unknown");
    accessSync(local, constants.R_OK | constants.X_OK);
    try { lstatSync(join(local, "project-workspace.json")); }
    catch (error) {
      if (missing(error)) {
        const after = lstatSync(local, { bigint: true });
        if (after.dev === stat.dev && after.ino === stat.ino && after.ctimeNs === stat.ctimeNs && realpathSync(local) === local)
          return `absent:${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
      }
      throw error;
    }
    return refuse("legacy");
  } catch (error) { if (error instanceof WorkspaceDirectoryError) throw error; return refuse("legacy-unknown"); }
}

interface Mount { id: string; device: string; root: string; at: string; type: string; source: string }
function procText(path: string, limit: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buf = Buffer.alloc(limit + 1);
    let n = 0;
    while (n < buf.length) { const got = readSync(fd, buf, n, buf.length - n, null); if (!got) break; n += got; }
    if (n > limit) return refuse("destination");
    return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, n));
  } finally { closeSync(fd); }
}
function mounts(): Mount[] {
  const decode = (value: string) => value.replace(/\\(040|011|012|134)/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
  const lines = procText("/proc/self/mountinfo", 1024 * 1024).trimEnd().split("\n");
  if (lines.length > 4096) return refuse("destination");
  return lines.map(line => {
    const [id, , device, root, at] = line.split(" ");
    const index = line.indexOf(" - ");
    const [type, source] = index === -1 ? [] : line.slice(index + 3).split(" ");
    if (!id || !device || !root || !at?.startsWith("/") || !type || !source) return refuse("destination");
    return { id, device, root: decode(root), at: decode(at), type, source: decode(source) };
  });
}
const localTypes = new Set(["btrfs", "ext2", "ext3", "ext4", "xfs", "tmpfs", "overlay"]);
const volumePath = (path: string, mount: Mount) => join(mount.root, path.slice(mount.at === "/" ? 1 : mount.at.length));
const sameVolume = (a: Mount, b: Mount) => a.device === b.device || a.type === "btrfs" && b.type === "btrfs" && a.source === b.source;
function pathMount(path: string, table: Mount[]): Mount {
  const matching = table.filter(row => containsWorkspacePath(row.at, path)).sort((a, b) => b.at.length - a.at.length);
  const mount = matching[0];
  if (!mount || matching[1]?.at === mount.at) return refuse("destination");
  return mount;
}
function checkMount(path: string, id: string, table: Mount[]): Mount {
  const mount = pathMount(path, table);
  if (mount.id !== id || !mount.root.startsWith("/") || !localTypes.has(mount.type)) return refuse("destination");
  const physical = volumePath(path, mount);
  // Enclosing views of a volume (e.g. Btrfs subvolumes) can be compared in
  // volume coordinates. A mount inside our own view or an exact/nested mount
  // of the directory itself is not a supported private workspace.
  if (table.some(row => row.id !== id && (containsWorkspacePath(path, row.at) ||
    sameVolume(row, mount) && containsWorkspacePath(physical, row.root)))) return refuse("destination");
  return mount;
}

function observeDirectory(path: string, privateRoot: string, table: Mount[]): { stamp: string[]; id: string; mount: string } {
  if (!isExactWorkspacePath(path)) return refuse("destination");
  const parts = path.slice(1).split("/"), fds: number[] = [], stamp: string[] = [];
  if (parts.length > 48) return refuse("destination");
  const uid = process.getuid?.();
  if (uid === undefined || uid !== process.geteuid?.()) return refuse("destination");
  try {
    let current = "/", address = "/", id = "", mount = "";
    for (const part of ["", ...parts]) {
      if (part) { current = join(current, part); address = `/proc/self/fd/${fds.at(-1)}/${part}`; }
      const fd = openSync(address, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY | constants.O_NONBLOCK);
      fds.push(fd);
      const stat = fstatSync(fd, { bigint: true }), visible = lstatSync(current, { bigint: true });
      const descriptor = `/proc/self/fd/${fd}`;
      if (!stat.isDirectory() || stat.dev !== visible.dev || stat.ino !== visible.ino || realpathSync(descriptor) !== current) return refuse("destination");
      if (containsWorkspacePath(privateRoot, current)) {
        if (stat.uid !== BigInt(uid) || (stat.mode & 0o077n) !== 0n || (stat.mode & 0o500n) !== 0o500n) return refuse("destination");
      } else if (stat.uid !== 0n && stat.uid !== BigInt(uid) || (stat.mode & 0o022n) !== 0n && (stat.uid !== 0n || !(stat.mode & 0o1000n))) return refuse("destination");
      accessSync(descriptor, constants.R_OK | constants.X_OK);
      id = `${stat.dev}:${stat.ino}`;
      stamp.push(`${id}:${stat.uid}:${stat.mode}`);
      if (current === path) {
        const mountId = /^mnt_id:\s*(\d+)$/m.exec(procText(`/proc/self/fdinfo/${fd}`, 4096))?.[1];
        if (!mountId) return refuse("destination");
        mount = checkMount(path, mountId, table).id;
      }
    }
    return { stamp, id, mount };
  } finally { for (const fd of fds.reverse()) closeSync(fd); }
}

/** Resolve existing ancestors of protected targets too (missing roots are not created). */
function physicalFuture(path: string): string {
  if (!isExactWorkspacePath(path)) return refuse("destination");
  const parts = path.slice(1).split("/");
  let current = "/";
  for (const [i, part] of parts.entries()) {
    const next = join(current, part);
    try { lstatSync(next); }
    catch (error) { if (missing(error)) return resolve(current, ...parts.slice(i)); throw error; }
    current = realpathSync(next);
  }
  return current;
}

/** Read-only snapshots, never caching or publishing a destination. */
export function observeWorkspaceDirectories(root: string, definitions: ReadonlyMap<string, string>, excludedPaths: readonly string[]) {
  try {
    if (process.platform !== "linux") return refuse("destination");
    const table = mounts();
    const excluded = [...new Set(excludedPaths)].sort().map(path => [path, physicalFuture(path)] as const);
    const base = observeDirectory(root, root, table);
    const found = new Map<string, { path: string; id: string; observation: ReturnType<typeof observeDirectory> }>();
    for (const [key, locator] of definitions) {
      const path = join(root, locator);
      if (path === root || !containsWorkspacePath(root, path)) return refuse("destination");
      if (excluded.some(pair => pair.some(other => overlaps(path, other)))) return refuse("overlap");
      const observation = observeDirectory(path, root, table);
      if (observation.mount !== base.mount || base.stamp.some((part, i) => observation.stamp[i] !== part)) return refuse("destination");
      const mount = pathMount(path, table);
      if (excluded.some(([, other]) => {
        const otherMount = pathMount(other, table);
        return sameVolume(mount, otherMount) && overlaps(volumePath(path, mount), volumePath(other, otherMount));
      })) return refuse("overlap");
      if ([...found.values()].some(other => observation.id === other.id || overlaps(path, other.path))) return refuse("overlap");
      found.set(key, { path, id: observation.id, observation });
    }
    if (JSON.stringify(mounts()) !== JSON.stringify(table)) return refuse("destination");
    return { found, stamp: JSON.stringify([excluded, base, [...found]]) };
  } catch (error) { if (error instanceof WorkspaceDirectoryError) throw error; return refuse("destination"); }
}
