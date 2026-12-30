import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import yaml from "js-yaml";

export type SelectionCause = "invalid" | "missing" | "drift" | "conflict" | "route" | "owner" | "ticket" | "work" | "delivery" | "budget" | "override-policy";
const diagnostics = new WeakMap<object, Readonly<{ cause: SelectionCause; bytes?: number }>>();
export class TrackedSelectionError extends Error {
  constructor(readonly causeCode: SelectionCause, readonly bytes?: number) {
    super(causeCode);
    diagnostics.set(this, Object.freeze({ cause: causeCode, bytes }));
  }
}
/** Diagnose only errors created here, without inspecting the thrown value. */
export function selectionDiagnostic(error: unknown) {
  return error !== null && typeof error === "object" ? diagnostics.get(error) : undefined;
}
export function requireSelection(ok: unknown, cause: SelectionCause = "invalid"): asserts ok {
  if (!ok) throw new TrackedSelectionError(cause);
}
export const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const hex = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const id = (value: unknown): value is string => typeof value === "string" && value.length <= 80 && /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(value);
export const locator = (value: unknown): value is string => typeof value === "string" && value.length <= 240 && /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/i.test(value);
export const own = Object.hasOwn;
export function object(value: unknown): Record<string, unknown> {
  requireSelection(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
export function fields(value: unknown, required: string[], optional: string[] = []) {
  const map = object(value);
  requireSelection(required.every(key => own(map, key)) && Object.keys(map).every(key => required.includes(key) || optional.includes(key)));
  return map;
}
export function list<T>(value: unknown, test: (item: unknown) => item is T): T[] {
  requireSelection(Array.isArray(value) && value.length <= 128 && value.every(test));
  requireSelection(new Set(value).size === value.length, "conflict");
  return value;
}
export const oneOf = <T extends string>(values: readonly T[]) => (value: unknown): value is T => values.includes(value as T);
export const choice = <T extends string>(value: unknown, values: readonly T[]): T => {
  requireSelection(oneOf(values)(value));
  return value;
};
export const optional = (map: Record<string, unknown>, key: string, fallback: unknown) => own(map, key) ? map[key] : fallback;
export function text(bytes: Buffer): string {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new TrackedSelectionError("invalid"); }
}
export function parse(bytes: Buffer) {
  requireSelection(bytes.length <= 128 * 1024);
  try { return yaml.load(text(bytes), { schema: yaml.JSON_SCHEMA }); }
  catch (error) { throw new TrackedSelectionError((error as { reason?: string }).reason === "duplicated mapping key" ? "conflict" : "invalid"); }
}
export function immutable<T>(value: T): Readonly<T> {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) immutable(item);
    Object.freeze(value);
  }
  return value;
}

/** Data only. Exact pins protect retained prose; this reader never loads code. */
export function sourceReader(root: string, eligible: () => boolean) {
  requireSelection(isAbsolute(root) && resolve(root) === root && realpathSync(root) === root, "owner");
  const owner = lstatSync(root);
  requireSelection(owner.isDirectory(), "owner");
  const sameRoot = () => {
    const now = lstatSync(root);
    return now.dev === owner.dev && now.ino === owner.ino && now.uid === owner.uid && realpathSync(root) === root;
  };
  function access(relative: string, pin: string | undefined, contents: boolean): Buffer | undefined {
    requireSelection(locator(relative));
    try {
      requireSelection(eligible() && sameRoot(), "owner");
      let path = root;
      const parts = relative.split("/");
      for (const [index, part] of parts.entries()) {
        path = join(path, part);
        const stat = lstatSync(path);
        requireSelection(stat.uid === owner.uid && (index === parts.length - 1 ? stat.isFile() : stat.isDirectory()), "owner");
      }
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        requireSelection(stat.isFile() && stat.uid === owner.uid && stat.size <= 1024 * 1024 && realpathSync(path) === path, "owner");
        if (!contents) {
          const named = lstatSync(path);
          requireSelection(named.dev === stat.dev && named.ino === stat.ino && sameRoot() && eligible(), "drift");
          return;
        }
        const bytes = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < bytes.length) {
          const count = readSync(fd, bytes, length, bytes.length - length, null);
          if (!count) break;
          length += count;
        }
        const after = fstatSync(fd), named = lstatSync(path);
        requireSelection(length === stat.size && stat.size === after.size && stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs &&
          named.dev === stat.dev && named.ino === stat.ino && realpathSync(path) === path && sameRoot() && eligible(), "drift");
        const captured = bytes.subarray(0, length);
        requireSelection(pin === undefined || sha(captured) === pin, "drift");
        return captured;
      } finally { closeSync(fd); }
    } catch (error) {
      if (error instanceof TrackedSelectionError) throw error;
      throw new TrackedSelectionError((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "owner");
    }
  }
  const read = (relative: string, pin?: string): Buffer => access(relative, pin, true)!;
  return Object.assign(read, { check(relative: string) { access(relative, undefined, false); } });
}
export type SourceReader = ReturnType<typeof sourceReader>;
