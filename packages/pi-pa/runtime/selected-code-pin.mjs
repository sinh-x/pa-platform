import { createHash } from "node:crypto";
import fs from "node:fs";

const identity = ["dev", "ino", "uid", "gid", "mode"];
const fileIdentity = [...identity, "size", "mtimeNs"];
const fileMetadata = [...fileIdentity, "nlink", "ctimeNs"];
const same = (a, b, keys) => keys.every(key => a[key] === b[key]);

function digest(fd, size) {
  if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid selected code size");
  const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(256 * 1024);
  const length = Number(size);
  for (let offset = 0; offset < length;) {
    const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, length - offset), offset);
    if (!count) throw new Error("Incomplete selected code snapshot");
    hash.update(buffer.subarray(0, count));
    offset += count;
  }
  return hash.digest("hex");
}

/** Private selected-host check for an already admitted, descriptor-pinned code
 * file. Never use for user files, selected document sources, or path admission. */
export function pinSelectedCode(fd, path, before) {
  const observe = () => {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink < 1n || !same(stat, fs.lstatSync(path, { bigint: true }), fileMetadata)
        || fs.realpathSync(`/proc/self/fd/${fd}`) !== path) throw new Error("Selected code association changed");
    return stat;
  };
  let previous = observe();
  if (!same(before, previous, fileMetadata)) throw new Error("Selected code metadata changed during pinning");
  const expected = digest(fd, previous.size);
  if (!same(previous, observe(), fileMetadata)) throw new Error("Selected code changed during pinning");
  return () => {
    const current = observe();
    if (!same(previous, current, fileIdentity)) throw new Error("Selected code identity changed");
    if (same(previous, current, fileMetadata)) return;
    // Nix store deduplication can change ctime and nlink of an unchanged inode.
    // Accept that drift only by matching the original complete digest and
    // proving that the descriptor and exact path stayed stable across hashing.
    if (digest(fd, current.size) !== expected || !same(current, observe(), fileMetadata)) {
      throw new Error("Selected code changed during revalidation");
    }
    previous = current;
  };
}
