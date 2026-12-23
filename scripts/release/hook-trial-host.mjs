// Controlled stand-in for Claude Code, Codex or Pi. It runs the hook commands
// or extension that PA prepared, on request from the trial. It contacts no
// model and says nothing about how the real host orders, trusts or times hooks.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const runtime = process.argv[2];
const args = process.argv.slice(3);
const option = name => args.flatMap((arg, i) => arg === name ? [args[i + 1]] : []);

if (runtime === 'codex' && args.at(-1) === '--help') {
  console.log('  --approve-for-me\n  --no-daemon\n  --json\n  -c, --config <key=value>');
  process.exit(0);
}
if (runtime === 'codex' && args.slice(-2).join(' ') === 'features list') {
  console.log('tui_extensions_statusline stable true\nhooks stable true');
  process.exit(0);
}

const dir = join(process.env.HOOK_TRIAL_DIR, process.env.PA_DEPLOYMENT_ID);
mkdirSync(dir, { recursive: true });
const session = runtime === 'claudecode' ? option('--session-id')[0] : 'trial-thread';
const headless = args.includes('--print') || args[0] === 'exec';
const handlers = [];
let registrations;

function command(line, event) {
  const result = spawnSync(line, { shell: true, input: JSON.stringify(event), encoding: 'utf8', timeout: 15000 });
  if (result.status !== 0 || result.stderr) return { denied: 'hook failed: ' + result.status + ' ' + result.stderr.slice(0, 300), broken: true };
  const reply = result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : undefined;
  return { denied: reply?.permissionDecision === 'deny' ? reply.permissionDecisionReason : null };
}

if (runtime === 'claudecode') {
  const settings = JSON.parse(readFileSync(option('--settings')[0], 'utf8'));
  registrations = { hooks: settings.hooks, statusLine: settings.statusLine ?? null };
} else if (runtime === 'codex') {
  registrations = { hooks: JSON.parse(readFileSync(process.env.HOOK_TRIAL_CODEX_HOOKS, 'utf8')).hooks,
    launch: args.filter(arg => arg.startsWith('hooks.') || arg.startsWith('mcp_servers.') || arg.startsWith('tui.')) };
  if (headless) for (const event of [{ type: 'thread.started', thread_id: session }, { type: 'turn.started' }]) console.log(JSON.stringify(event));
  else for (const { hooks } of registrations.hooks.SessionStart) for (const hook of hooks) {
    command(hook.command, { hook_event_name: 'SessionStart', session_id: session, cwd: process.cwd(), source: 'startup' });
  }
} else {
  const extensions = option('--extension');
  registrations = { extensions };
  const track = extensions.find(path => path.endsWith('/track-extension.js'));
  if (track) {
    const { default: register } = await import(pathToFileURL(track).href);
    register({ on(event, handler) { if (event === 'tool_call') handlers.push(handler); } });
  }
}

async function call({ tool, input }) {
  const began = performance.now();
  let checks = 0, denied = null, broken = false;
  if (runtime === 'pi') {
    for (const handler of handlers) {
      checks++;
      const reply = await handler({ toolName: tool.toLowerCase(), input }, { cwd: process.cwd() });
      if (reply?.block) { denied = reply.reason; break; }
    }
  } else for (const { hooks } of registrations.hooks.PreToolUse ?? []) for (const hook of hooks) {
    checks++;
    const reply = command(hook.command, { hook_event_name: 'PreToolUse', session_id: session, cwd: process.cwd(), tool_name: tool, tool_input: input });
    broken ||= !!reply.broken;
    denied ??= reply.denied;
  }
  return { checks, denied, broken, ms: Math.round(performance.now() - began) };
}

function publish(name, value) {
  const path = join(dir, name);
  writeFileSync(path + '.tmp', JSON.stringify(value));
  renameSync(path + '.tmp', path);
}

const { PA_HOOK_DUTIES: duties, CLAUDE_CODE_ENABLE_TODO_TOOLS: taskTools, PA_RUN_UTILITIES: utilities, PA_RUN_CONTEXT: context } = process.env;
publish('ready.json', { pid: process.pid, runtime, headless, duties, taskTools, utilities, context, registrations,
  command: runtime === 'claudecode' && existsSync(join(option('--plugin-dir')[0], 'commands/context.md')) });
// End when the trial does, even if it stops without asking.
const deadline = Date.now() + 240_000;
for (let step = 1; Date.now() < deadline; step++) {
  const path = join(dir, 'step-' + step + '.json');
  while (!existsSync(path) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15));
  if (!existsSync(path)) break;
  const request = JSON.parse(readFileSync(path, 'utf8'));
  if (request.exit) break;
  publish('reply-' + step + '.json', await call(request));
}
if (runtime === 'codex' && headless) console.log(JSON.stringify({ type: 'turn.completed' }));
process.exit(0);
