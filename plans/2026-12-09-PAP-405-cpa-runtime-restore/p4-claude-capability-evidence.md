# P4 — Claude Code capability evidence (PAP-405)

Observed 2026-12-09 with `claude` 2.1.337 (Linux), headless probe (`claude -p`, model haiku)
run from a scratch directory outside any PA deployment. Probe assets: a per-launch
`settings.json` with a logging hook for six events, a plugin directory with one skill and
one command, an empty MCP config.

Launch flags used:
`--session-id <uuid> --restricted --tools "Bash,Read,Skill" --settings <file> --plugin-dir <dir> --mcp-config <file> --strict-mcp-config --append-system-prompt <text> --permission-mode acceptEdits`

| Question | Result | Evidence |
|---|---|---|
| Pre-allocated session id is honoured | **Observed: yes** | Result JSON and every hook payload carry the supplied UUID |
| Hooks from `--settings` run under `--restricted` | **Observed: yes** | SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, SessionEnd all logged |
| Hook payload fields | **Observed** | All events: `session_id`, `transcript_path`, `cwd`, `hook_event_name`. PreToolUse/PostToolUse add `tool_name`, `tool_input`, `tool_use_id` (+ `tool_response`, `duration_ms` on Post). SessionEnd adds `reason`. SessionStart adds `source`. |
| Hook process inherits the launcher environment | **Observed: yes** | `PA_DEPLOYMENT_ID` set on the launcher was visible in every hook |
| PreToolUse can deny a tool call | **Observed: yes** | `permissionDecision: "deny"` blocked the Bash call; reported under `permission_denials` |
| Transcript location | **Observed** | `~/.claude/projects/<cwd with / replaced by ->/<uuid>.jsonl`, also given as `transcript_path` |
| Personal `CLAUDE.md` excluded under `--restricted` | **Observed: yes** | The model reported no ai-usage instructions (present in the operator's global CLAUDE.md) |
| Personal skills (`~/.claude/skills`) excluded under `--restricted` | **Observed: yes** | Skill list contained none of the operator's personal skills |
| Plugin skills and commands from `--plugin-dir` load | **Observed: yes, namespaced** | Listed as `pa-probe:pa-probe-skill` and `pa-probe:pa-probe` (`<plugin>:<name>`) |
| Claude Code's bundled skills remain | **Observed: yes** | `dataviz`, `code-review`, `simplify`, `loop`, `schedule`, `claude-api`, `init`, `security-review`, … still listed. `--disable-slash-commands` would remove plugin skills too, so it is not used. |
| `--strict-mcp-config` removes other MCP servers | **Observed: yes** | Zero `mcp__*` tools |
| `--tools` limits built-ins | **Observed: yes** | Tool list was exactly `Bash`, `Read`, `Skill` |
| `--append-system-prompt` delivered | **Observed: yes** | The model returned the marker codename |
| SessionEnd fires on normal `-p` exit | **Observed: yes** | `reason: "other"` |
| SessionEnd fires on SIGINT/SIGTERM | **Not observed** | The signal probe exited before the signal was sent. The wrapper therefore always copies the transcript itself after the child exits (RC-LIFE workaround). |
| SessionEnd on interactive `/exit` | **Not observed** | Needs a TUI run (UAT) |
| `EnterWorktree` / `--worktree` can be disabled | **Not observed** | Not in the `--tools` list, so unavailable by allowlist; explicit deny in the gate hook is kept as defence in depth |
| MCP elicitation | **Not observed** | Deferred to the MCP server phase |
| Operator's personal hooks excluded | **Inferred, not directly observed** | User settings were ignored (no personal CLAUDE.md/skills); no direct hook-absence probe was run |

## Consequences for the claudecode profile

- RC-ID, RC-PRIMER, RC-GATE, RC-LIFE (normal exit), RC-OBS, RC-TRANSCRIPT, RC-ISOLATE, RC-SKILLS: confirmed `native`.
- Isolation recipe: `--restricted` + `--settings` + `--plugin-dir` + `--strict-mcp-config` + explicit `--tools`. `--setting-sources` is not needed. `--bare` is unsuitable (skips hooks, needs an API key).
- The primer must list plugin skills by their namespaced names (`<plugin>:<skill>`).
- Bundled Claude Code skills cannot be removed without also removing PA plugin skills; this is recorded as a residual in the profile note.
