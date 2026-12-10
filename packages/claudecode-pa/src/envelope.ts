// Per-deployment Claude Code configuration (PAP-405). Everything is written inside
// the deploy dir and passed by flag; nothing is ever written to ~/.claude.
import { chmodSync, cpSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExecutionPlan } from "@pa-platform/pa-core";

export const CLAUDE_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"] as const;
/** Plugin name; Claude Code lists its skills as `pa:<skill>`. */
export const PA_PLUGIN_NAME = "pa";

/**
 * Built-in tools offered to an ordinary CPA session. `--restricted` removes the
 * command-running tools unless they are named, so the list is explicit. Names the
 * installed Claude Code does not know are ignored by it.
 */
export const CLAUDE_ORDINARY_TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "Skill", "Agent", "NotebookEdit", "WebSearch", "WebFetch", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "AskUserQuestion"] as const;

export interface ClaudeEnvelope {
  readonly root: string;
  readonly settingsPath: string;
  readonly pluginDir: string;
  readonly mcpConfigPath: string;
  readonly skills: readonly string[];
  readonly files: readonly string[];
}

export function defaultHookScriptPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "bridge", "hook.js");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function writePrivate(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, body, { encoding: "utf8", mode: 0o600 });
}

export function writeClaudeEnvelope(input: { deployDir: string; plan?: Pick<ExecutionPlan, "skills">; hookScriptPath?: string; nodePath?: string }): ClaudeEnvelope {
  const root = resolve(input.deployDir, "claudecode");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const hookScript = input.hookScriptPath ?? defaultHookScriptPath();
  const node = input.nodePath ?? process.execPath;
  const files: string[] = [];

  const hooks: Record<string, unknown> = {};
  for (const event of CLAUDE_HOOK_EVENTS) hooks[event] = [{ hooks: [{ type: "command", command: `${shellQuote(node)} ${shellQuote(hookScript)} ${event}` }] }];
  const settingsPath = resolve(root, "settings.json");
  writePrivate(settingsPath, `${JSON.stringify({ hooks, permissions: { deny: ["EnterWorktree", "ExitWorktree"] } }, null, 2)}\n`);
  files.push(settingsPath);

  const mcpConfigPath = resolve(root, "mcp.json");
  writePrivate(mcpConfigPath, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`);
  files.push(mcpConfigPath);

  const pluginDir = resolve(root, "plugin");
  const manifest = resolve(pluginDir, ".claude-plugin", "plugin.json");
  writePrivate(manifest, `${JSON.stringify({ name: PA_PLUGIN_NAME, version: "1.0.0", description: "PA deployment resources for this session" }, null, 2)}\n`);
  files.push(manifest);

  const skills: string[] = [];
  for (const skill of input.plan?.skills ?? []) {
    // A selected skill is a directory holding SKILL.md, or the SKILL.md file itself.
    const source = existsSync(skill.path) && statSync(skill.path).isFile() ? dirname(skill.path) : skill.path;
    if (!existsSync(resolve(source, "SKILL.md"))) continue;
    const target = resolve(pluginDir, "skills", skill.name);
    cpSync(source, target, { recursive: true, dereference: true });
    skills.push(skill.name);
    files.push(target);
  }
  return Object.freeze({ root, settingsPath, pluginDir, mcpConfigPath, skills: Object.freeze(skills), files: Object.freeze(files) });
}
