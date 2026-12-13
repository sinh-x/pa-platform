# Interactive Codex sessions

Run `pa run codex` from the directory where you want to work. PA starts the
native Codex CLI on your PATH. Existing repositories are supported. Install a
Codex CLI with `--approve-for-me` and `--no-daemon` (checked with 0.177.4).
Use `codex --help` to check those options. PA checks them before a live launch
and stops if it cannot verify them. Your existing sign-in, operator settings,
workspace rules and managed restrictions still apply.

```sh
pa run codex
pa run codex --auto
pa run codex --team analyst --mode analyze --ticket PAP-442 --dry-run
pa run codex --ticket PAP-442 --objective "Review the launcher"
pa run codex --model quick -- --no-alt-screen
```

Both of the first two commands use `codex --approve-for-me --no-daemon`.
The dedicated local process keeps session environment and PID tracking together.
[Auto-review](https://learn.chatgpt.com/docs/sandboxing/auto-review) covers
eligible permission requests in the initial conversation with workspace-write.
It can refuse requests. It grants no PA approvals. Check native permissions
again if you change conversations. PA never retries with broader permissions.

## What gets shared

Dry-run creates a private deployment directory and primer, prints the selected
model source, command and paths, and skips Codex, registration and worktree
changes. It cannot establish whether a live launch or a hook will work.
Use `--ticket` to override PA_TICKET_ID. A mode that requires a ticket checks
for its presence. Verify the actual ticket before relying on its contents.

A team or objective starts one prompt asking Codex to read the private primer.
This works even with `--no-alt-screen`. The primer includes the selected role,
mode objective, skill references or inline content, checkout and ticket facts.
Missing optional skills produce a warning. Missing requested instructions
stop the launch. A plain session waits for input. The optional startup hook
supplies a primer reference. Keep secrets out of objectives, which PA also
records in the registry. A model reading or following instructions requires
separate observation.

## Model selection

Use `--model` for a native ID or PA alias. Use `-- -m NAME` or
`-- --model=NAME` to select an exact native ID without alias lookup.
Choose one selector. The only other supported native option is
`--no-alt-screen`. PA rejects additional prompts, subcommands, configuration,
permission, sandbox and directory overrides. Use the native configuration
for provider selection. The Pi provider `openai-codex` still runs Pi.

Example PA config (replace the example ID with an available model):

```yaml
defaults:
  codex_model: gpt-6.2-astra
model_aliases:
  codex:
    openai:
      quick: gpt-6.2-astra
```

Explicit selection wins. Otherwise PA uses the first defined `codex_model`
on the mode, team, local defaults or external defaults. When none is set,
Codex chooses. Alias groups use the local configuration first. Qualify an
ambiguous alias as `group/alias`. Group names disambiguate aliases only.
No default launcher change or PAPC edit is required.

## Optional PA hooks

**PA enforcement is unverified. Use this route for ordinary interactive work only.**
The adapter never modifies a Codex profile or grants hook trust. A missing
or untrusted bridge leaves native controls in effect. The launch warning is
unconditional because PA cannot prove that Codex will run a trusted hook.

1. Inspect the installed definitions at `$out/share/pa-codex/hooks.json`,
   where `out` is the Nix package output containing `bin/pa`. Check that both
   commands refer to that output's absolute `bin/pa-codex-hook`.
2. If permitted, merge the two hook entries into your existing Codex
   `$CODEX_HOME/hooks.json` (normally `~/.codex/hooks.json`). Preserve other
   entries and avoid duplicate registration across configuration layers.
   Managed installations can have their administrator register the same
   definitions through the approved configuration.
3. Review the exact definitions in `/hooks` and trust them only after inspection.
   Recheck after updates. A changed store path requires renewed review.
   Verify startup and a harmless tool call in an ordinary session. To remove
   the integration, remove only the two PA entries and restart Codex.

SessionStart stores the native session ID under the corresponding deployment.
PreToolUse checks Bash and declared patch targets through PA's shared policy.
A refusal returns an explicit denial. Native [hook behavior](https://learn.chatgpt.com/docs/hooks)
allows gaps on errors, timeouts, untrusted definitions and unsupported tool
paths. This bridge does not establish isolation or complete tool coverage.

## Status and recovery

Use the printed deployment ID with `pa status <id>`. If registration fails,
the ordinary session can continue unrecorded. A clean exit without a completion
record is partial. An interrupted process can be recorded as crashed. Verify
the actual session and any work before retrying. Retain the primer and registry
history if an outcome is uncertain. To roll back, select the prior PA package
and review any optional hook entries referencing the removed version.

This first phase excludes Codex headless and ticket-worktree launches, usage
rollup, managed deploy, API dispatch, Manager delegation and protected team
workflows. Choosing a team supplies instructions only. Use existing Pi or
Claude Code routes for capabilities that require them.
