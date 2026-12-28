# Tracked Codex sessions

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

Both `pa run codex` and `cxpa run` default to the Rogue-One team. With no
objective, an interactive Rogue-One session starts with one setup turn, even
when you select `--team rogue-one` explicitly. This can use a model request.
The prompt asks Codex to read the private primer and required role resources,
stop if a read fails, and wait for your first task. A ticket alone assigns no
work. An objective or a different explicit team starts a prompt asking Codex
to read the primer and begin the assignment. Both paths work with
`--no-alt-screen`.

The primer includes the selected role, mode objective, skill references or
inline content, checkout and ticket facts. Missing optional skills produce a
warning with a short skill name or its position in the mode’s list. Missing
requested instructions stop the launch. The optional startup hook supplies a
primer reference. Keep secrets out of objectives, which PA also records in
the registry. Observe the session separately to verify that the model reads
and follows the instructions.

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

[Reasoning effort](tracked-reasoning-effort.md) is independent of model selection.
Use `--effort` for a one-run override; do not pass native `-c`. When PA cannot
verify that an effort request leaves the native default model unchanged, select
that model explicitly or omit the effort request.

## Optional PA hooks

**PA enforcement is unverified. Use this route only for ordinary work within native permissions.**
The adapter never modifies a Codex profile or grants hook trust. A missing
or untrusted bridge leaves native controls in effect. The launch warning is
unconditional because PA cannot prove that Codex will run a trusted hook.

The hooks also need a PAPC release that your PA installation selects. The
default package selects none. Codex then starts with native permissions and one
warning. The installation owner follows the [release guide](pap-463/hook-releases.md)
before you register the entries below.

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

To update PA safely, publish and activate a release record for the new package
first. Then switch packages and review the changed entries in `/hooks`. Keep the
[earlier package](pap-463/hook-releases.md#keep-the-earlier-pa-package) until every
Codex session that started from it has ended.

SessionStart stores the native session ID under the corresponding deployment.
The bridge binds only the first conversation. Switching conversations in the
same process, including with `/new`, leaves that binding unchanged. The bridge
denies tool calls from another conversation. Check the original conversation
and any completed work before resuming there. A PA denial remains recorded
even if later calls succeed.

PreToolUse checks Bash and declared patch targets through PA's shared policy.
A refusal returns an explicit denial. Native [hook behavior](https://learn.chatgpt.com/docs/hooks)
allows gaps on errors, timeouts, untrusted definitions and unsupported tool
paths. This bridge does not establish isolation or complete tool coverage.

## Where PA checks stop

PA checks a selected mode before preview, registration, or the Codex version
probe. A managed session, document profile, capability policy, or nonempty
`requires` list stops the launch. Codex has no verified PA capability profile.
Check the mode with the team owner and use a runtime that satisfies its
requirements. Keep the original requirements in place.

An ordinary interactive session can still run without a hook. Use it only
for work that is safe under the existing native permissions. The following
checks apply when the trusted bridge receives a matching session event.

| Operation | Bridge behavior | Limit |
| --- | --- | --- |
| Shell commands | Check the declared command and declared working directory against the shared shell policy, including redirection rules. | Shell analysis covers a bounded grammar. It cannot predict every program's behavior. |
| Native patches | Check every add, delete, update and move endpoint before admitting the batch. Check existing ancestors for new paths. Reject ambiguous framing, traversal and unresolved links. | These are preflight checks. Filesystem changes after the check remain possible. |
| Other tools | Check declared path fields relative to the tool’s selected directory. | Opaque MCP arguments, child processes and alternate writers have no general containment guarantee. |
| Continued input | The initial shell command can be checked. | Later stdin writes do not receive their own tool check. |

Use the native patch tool when possible. The bridge checks literal patches
in standalone shell invocations with a single-quoted argument or a quoted
heredoc delimiter. It refuses ambiguous shell patch forms. The hook and
event stream publish the thread pointer atomically without overwriting it.

An unreadable policy, malformed operands or mismatched session produces a
native denial when the bridge is running. The decision does not depend on
writing an activity log. A silent reply leaves native permissions in charge.
A missing, untrusted, timed-out or interrupted hook cannot provide this
guarantee. No protected workflow is enabled by installing the bridge.

## Verify the installed safety checks

From the repository root, build the package and run the verifier with Node 22.

```sh
out=$(nix build --no-link --print-out-paths .#default) &&
  node scripts/dev/verify-codex-safety.mjs "$out"
```

The verifier creates a disposable home, registry and team. It sends synthetic
events to the packaged hook and checks the responses for shell commands,
patches, aliases, a declared MCP path and an invalid local policy.

For launch checks it substitutes a local test process for Codex. That process
deliberately reads and writes fixture files after a missing, malformed,
interrupted or timed-out hook. Each ordinary launch must demonstrate the
effect. The same request under a managed mode or a mode requiring `RC-GATE`
must stop before the runtime probe in both interactive and headless runs,
leave no process or read marker and preserve the file hashes.

This checks PA's refusal before launch. Native hook trust, live Codex
behavior and containment of other writers require separate verification.

## Daily token usage

Run `pa usage daily --runtime codex` to read saved Codex responses. The default
`all` also includes Pi and Claude Code. Use `--codex-session-dir` to select a
different session folder. See the [usage reference](api/cli-reference.md#usage-daily)
for date boundaries, duplicate handling and incomplete history.
When a saved cumulative checkpoint exceeds the unique response tokens
in that rollout, PA flags incomplete history. Only responses contribute
to the reported total.

To verify a package with the native Codex CLI, run
`python3 scripts/dev/verify-codex-rollout.py "$out/bin/pa"`. Add `--repeat 10` for ten independent runs. Failed fixtures remain private for local diagnosis. Each run uses a
temporary home, a loopback server with two scripted responses and a disposable
Git repository. It checks an ordinary shell write without trusting the fixture
hook, then repeats the report after copying the rollout. No sign-in is needed.
A second run uses the installed PA background launcher. It checks the task
lifecycle, staged completion, transcript association and log privacy with the
same scripted provider. Its fixture Manager previews Codex, Pi and Claude Code
Implement commands and checks that no child deployment was created.
The verifier then checks the Codex preview against fixed arguments and runs
one scripted Implement session in a disposable Treehouse lease. It verifies the
selected branch, retained lease and stable usage across all three sessions.
These checks use a temporary profile and synthetic team instructions.

## Background work and ticket checkouts

```sh
pa run codex --headless --objective "Summarize changes" --dry-run
pa run codex --ticket PAP-442 --ticket-worktree --objective "Review the checkout" --dry-run
```

Remove `--dry-run` to request an actual launch. Background work requires
a team or objective. It uses `codex exec --approve-for-me --json` with a
private primer and accepts no passthrough. PA returns the deployment ID
and private log path after starting the supervisor. A start confirms no
work outcome. Use `pa status <id>` to check progress. Raw model output,
commands and provider errors are excluded from the background log.

An explicit ticket worktree uses PA's existing Treehouse selection. PA
retains the lease after exit. A preview leaves branches and leases unchanged.
Review the branch before working. Selection grants no managed writer rights.

The supervisor checks the recorded launch against the parent digest, registry,
executable, argument list and selected checkout. It claims the launch once.
If the reply is lost, check the original deployment before requesting more work.
A running entry or unresolved start can block another launch. Inspect the
registry and the original process before recovery. A missing PID alone cannot
establish that a worker has stopped.

## Status and recovery

Use the printed deployment ID with `pa status <id>`. A transcript path
appears only when a unique local rollout matches the thread ID, checkout
and launch interval. PA checks the session metadata in nearby date folders
under the selected Codex home. Missing or ambiguous evidence omits the path.

If registration fails, an interactive session can continue unrecorded. Background launches stop.
Use `pa registry complete <id> --status success --summary "…"`
from the owning session only when the work has succeeded. PA stages the
result until exit. Select `partial` or `failed` for incomplete or failed work.
A clean exit without a completion record is partial. A command inside a
background turn may return a nonzero code, such as a search with no matches.
PA records `command.nonzero` and continues checking the turn. Confirm the goal
was achieved before staging success. A PA hook denial in either interactive
or background use marks the deployment failed on normal exit. A denial or invalid
event stream, including malformed UTF-8, prevents a staged success.
A delivered denial invalidates a pre-existing launch receipt and separately
attempts to save a denial marker. An absent or unreadable receipt prevents
success even if the marker could not be created. Neither file can prove
delivery if the hook never runs or storage prevents both changes.
An unfinished command also prevents success. The recorded PID belongs to
the native child. Its launcher can still be saving the result after the child
exits. `pa status <id> --wait` observes that result. Set
`PA_STATUS_WAIT_TIMEOUT=60` to stop waiting after a minute without changing
the deployment. If the launcher disappears, have the PA owner reconcile the
original record before retrying.

Inspect `pa status <id>` and `pa registry show <id>` with the PA owner.
Check the launcher, its deployment directory and any work already performed.
Bulk sweep and clean skip Codex. Only the matching active session can
stage completion. After confirming abandonment and inspecting the work,
the PA owner can run `pa registry sweep --codex <id> --fix` outside a
deployment. This records a crash for that ID only. It requires an exclusive
lock on the matching launch record and checks that no native child remains.
A late supervisor checks the terminal record before it can start work.
If the launch lacks ownership evidence, a process remains, or a child
may have started without a recorded PID, keep the run blocked and escalate
to the registry owner. Never remove lock files to force recovery.

Headless startup diagnostics omit raw stderr. Check the exit code and
verify sign-in and provider configuration locally. If necessary, open
a bare foreground session for diagnosis after resolving the original run.
Avoid replaying the original objective.
An unsuccessful process exit or
signal takes precedence. If the supervisor reply is lost, follow the same
deployment. PA keeps the original start and retries transient settlement
errors against that ID. An interrupted process can be recorded as crashed. Verify
the actual session and any work before retrying. Retain the primer and registry
history if an outcome is uncertain. To roll back, select the prior PA package
and review any optional hook entries referencing the removed version.

This adapter excludes managed deploy, API dispatch and protected team
workflows. Choosing a team supplies instructions only. Use existing Pi or
Claude Code routes for capabilities that require them.

### When a start or task update stays blocked

PA reserves a background start with a SQLite lock on `.start-<hash>.sqlite` in the
deployments directory. The hash covers the physical checkout, team and
mode. Pi, Claude Code and Codex share this reservation for tracked
background starts. PA checks the retained checkout before switching its
branch. A running Codex record remains visible and blocks conflicting
starts until settlement, even after the native process exits.
The operating system releases the lock when the process exits, including
after an interruption. The file remains available for reuse. Older
`.start-<hash>` reservations require owner inspection. Task updates reserve
`deployment-tasks.json.lock` in that deployment's directory. A process
interruption can leave the task reservation behind.

Use `pa status <id>` for the recorded ID and check the original launch or
task result with the PA owner. For tasks, `cxpa task list` in the original
running session can still read the snapshot. If the ID is unavailable,
give the owner the checkout, team, mode and time of the attempted operation.
Preserve the files. The PA owner must reconcile the registry, the original
operation and any active writer before resolving a stale reservation.
A missing process ID alone cannot establish that the reservation is stale.

## Manager preview

From a tracked Builder Manager, use `pa delegate --runtime codex --headless`
to print the background Implement command. The preview records an activity
entry and starts no child. Omit the runtime to use the tracked Manager's
runtime. A Codex Manager must match the running registry entry, start event,
launch identity, registered repository and an active ticket for that project.
A managed Manager cannot select a Codex child.

Running the printed command is a separate decision. Check the original
assignment and running deployments first. An authorized start uses a new
deployment and its own native review settings. No writer permission, hook
trust or workflow approval transfers from the Manager.

## Session tasks and reports

The [sample team](api/configuration.md#shared-team-instructions) shows how a nonblank description and optional shared file appear once before selected roles, even without agents. Codex uses `pa` for the adapter token. Check the [saved primer](tracked-run-capabilities.md#check-the-sample-team) separately from the kickoff. Team selection leaves hook enforcement unverified and grants no managed deployment access.

Team primers include configured team and mode guides and the guides selected
for the registered repository. Relative links start at each named source.
A missing required guide blocks launch. Check the guide number in team, mode,
then project order. Codex uses the shell helpers below for task tracking.

Use the packaged `cxpa` helper from the running tracked Codex session.
It verifies the deployment and launch before accessing session records.
Successful requests print JSON. A refusal goes to stderr and exits with 1.

```sh
cxpa task add "Check acceptance evidence"
cxpa task list
cxpa task start 1
cxpa task complete 1
cxpa report list
cxpa report resolve reports/session.html
```

Use the ID returned by the task list. Finish or cancel the active task
before starting another, except when handing off to its child. For example,
`cxpa task add "Check reload" --parent 1 --estimate-seconds 90` adds a child
with a 90-second estimate. Both flags are optional. Start the parent first.
Starting its child pauses the parent. Resolve each child before starting
a sibling, then close the parent separately. Use `cxpa task cancel <id>` for abandoned work.
PA status reads the same deployment task snapshot.

Report lookup requires the registered checkout and associated ticket.
Use a relative path under this deployment's artifacts. The shared reader
checks the attachment and distinguishes verified evidence from a visible
link without matching audit evidence. It cannot add a link, replace the
primary report, publish an analysis package or record a human decision.
When a required role tool is unavailable, record the gap and leave the
decision with the role owner.

### Reading task time

Use `pa status <deployment-id>` for the tree or `pa context` in the session.
Use `pa context --statusline` with empty stdin for a compact preview.
Parent elapsed time runs from the first start, including waits. Computed time
adds each direct child's duration, including timed cancellations. Overlapping
work can make the sum larger than the parent's elapsed time. Check the timed
count before relying on a subtotal. An interrupted task has no known end.

Interactive `pa run codex` sessions select **PA task progress** by default
when Codex supports status line providers and the feature is enabled.
The launcher supplies the packaged provider for this process only. It leaves
your saved layout, standalone Codex and headless launches unchanged.
Use `PA_RUN_CONTEXT=0 pa run codex` to keep your usual footer for a launch.
A dry run previews the requested settings without checking host support.

When the selected release supports it, PA also registers one startup command
for this launch through Codex session flags. The footer can then appear before
the first task. Review the Node command ending in
`codex-pa/dist/bridge/status-start.js` in `/hooks`. Codex controls trust and
may save your choice. PA never edits your profile or grants trust. If you
want no saved trust decision, leave the hook untrusted and use the first task
instead. A trust decision after startup may require another launch.
Set `PA_RUN_SESSION_START=0` to stop registering the command. This display hook does
not enable the optional tool bridge or record a transcript pointer.

With a trusted SessionStart hook, a fresh interactive session shows its verified
identity and **No task added yet**. Missing or unreadable task evidence stays
unavailable. Without the hook, the footer shows **PA · Waiting for first task**. When
Codex first adds a task with `cxpa task add`, PA saves it in the current
launch's task list. Switching threads within that launch keeps the list.
Opening a transcript in a separate launch does not transfer its tasks.
Display access grants no hook permissions or access to a transcript.

Older sessions without a launch task owner use a private thread digest for
display. Switching threads hides those tasks until you return.
The optional plugin in `share/pa-codex/plugin`
can be selected manually in `/statusline`. It ignores unrelated legacy launches
and requires one verified match.

**PA unavailable** means PA could not verify the session or read its
progress. Older sessions cannot adopt an existing list from a later command.
Use `pa status <deployment-id>` to read it. For new work, start
`pa run codex` with the updated PA and `cxpa` on your PATH.
