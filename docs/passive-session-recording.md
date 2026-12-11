# Record ordinary local sessions

`pa run` and managed deployments already have their own tracking. To observe sessions you launch directly with `claude` or `pi`, enable one of the standalone observers below. Installing PA alone does not enable them.

The observer appends start and end observations to `$PA_AI_USAGE_HOME/passive-sessions/<runtime>/<native-session-id>.jsonl` (default root: `~/Documents/ai-usage`). The records contain timestamps, native session IDs, working directories and known lifecycle reasons. They do **not** contain prompts, tool inputs or outputs, transcripts, or an inferred task outcome. PA deployment sessions are skipped. On Unix, the recorder creates private directories (`0700`) and files (`0600`); if it cannot write, the session continues without a recording warning.

These files are separate from the deployment registry and are not shown by `pa status`. Resuming a conversation adds observations to the same file. Abrupt exits can leave a start without an end, and concurrent use of the same conversation does not imply one process per file. Treat these records as observations, not as proof that a particular process is alive or a ticket is complete.

## Claude Code

Merge the two entries below into the `hooks` object of your user settings (`~/.claude/settings.json` by default). Retain any existing entries. This example assumes PA is installed in your Nix profile; substitute your actual install prefix if different.

```json
{
  "hooks": {
    "SessionStart": [{"hooks": [{"type": "command", "command": "\"$HOME/.nix-profile/libexec/pa-passive-claude\"", "timeout": 2}]}],
    "SessionEnd": [{"hooks": [{"type": "command", "command": "\"$HOME/.nix-profile/libexec/pa-passive-claude\"", "timeout": 2}]}]
  }
}
```

The hook returns no decisions or context, and does not change Claude Code's settings or permissions. Remove only these entries to stop recording future sessions.

## Pi

Add the installed extension path to the `extensions` array of your Pi user settings (`~/.pi/agent/settings.json` by default). Use an absolute path and keep existing entries:

```json
{
  "extensions": ["/home/you/.nix-profile/share/pa-platform/packages/pi-pa/dist/passive-extension.js"]
}
```

Restart Pi to verify that a plain session creates a journal. In-memory Pi sessions (`--no-session`) are skipped. The extension registers only lifecycle observers: no tools, prompts, permission changes or result rewriting. Remove its settings entry to stop recording future sessions.
