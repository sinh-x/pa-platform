import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { HookBinding } from "./release.js";

export interface NativeCall { name: string; input: Record<string, unknown>; cwd: string }

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw Error();
  return value;
}

// Accept only a single, literal shell patch. Never execute shell text.
function shellPatch(command: string) {
  const literal = /^(?:apply_patch|applypatch)[ \t]+'([^']+)'$/.exec(command.trim());
  if (literal) return literal[1];
  const lines = command.trim().split("\n");
  const opening = /^(?:apply_patch|applypatch)[ \t]*<<[ \t]*(['"])([A-Za-z_][A-Za-z0-9_]*)\1[ \t]*$/.exec(lines.shift()!);
  if (!opening || lines.pop() !== opening[2] || lines.includes(opening[2]!)) throw Error();
  return lines.join("\n");
}

/** Worker only. Resolve paths after the supervisor has started the clock. */
export function mapRequest({ runtime, mode }: Pick<HookBinding, "runtime" | "mode">, call: NativeCall) {
  const { input } = call;
  if (!input || typeof input !== "object" || Array.isArray(input) || !isAbsolute(text(call.cwd))) throw Error();
  const name = text(call.name).toLowerCase().replace(/^functions\./, "");
  const dirs = runtime === "codex" ? ["cwd", "workdir"].filter(key => Object.hasOwn(input, key)) : [];
  if (dirs.length > 1) throw Error();
  const dir = dirs.length ? text(input[dirs[0]!]) : call.cwd;
  const cwd = realpathSync.native(isAbsolute(dir) ? dir : call.cwd + "/" + dir);
  if (!statSync(cwd).isDirectory()) throw Error();
  const paths: string[] = [];
  for (const key of ["path", "filePath", "file_path", "notebook_path"]) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    if (Array.isArray(value)) {
      if (!value.length) throw Error();
      paths.push(...value.map(text));
    } else paths.push(text(value));
  }
  const base = { api: "pa-tool-check/v1", runtime, mode, cwd, paths };
  if (name === "apply_patch" && Object.hasOwn(input, "cmd")) throw Error();
  if (name === "apply_patch") return { ...base, tool: "patch", patch: text(input.command) };
  if (["bash", "shell", "execute", "exec_command", "shell_command"].includes(name)) {
    if (Object.hasOwn(input, "cmd") && Object.hasOwn(input, "command")) throw Error();
    const command = text(Object.hasOwn(input, "cmd") ? input.cmd : input.command);
    const patch = /\bapply_?patch\b|\*\*\* Begin Patch/.test(command) ? shellPatch(command) : undefined;
    return { ...base, tool: "shell", command, ...(patch ? { patch } : {}) };
  }
  if (["read", "write", "edit", "multiedit", "notebookedit", "multi_edit", "notebook_edit"].includes(name) && !paths.length) throw Error();
  return { ...base, tool: paths.length ? "file" : "other" };
}
