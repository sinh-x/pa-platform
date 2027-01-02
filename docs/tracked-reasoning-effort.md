# Reasoning effort for tracked runs

Use `--effort <level>` (or `--effort=<level>`) on `pa run pi`, `pa run claude`, or
`pa run codex`. The same option works on `ppa run` and `cpa run`. It controls the
initial request for this launch, including with `--headless`. It does not choose
or change the model, edit native settings or apply to managed deploy or resume.

## Set a default or override it once

In **ordinary team YAML**, set `reasoning_effort` on the team, any mode, or both.
For example, `teams/reasoning-demo.yaml`:

```yaml
name: reasoning-demo
objective: Review the local changes and summarize them.
agents: []
reasoning_effort: medium
default_mode: analyze
deploy_modes:
  - id: analyze
    label: Analyze
    reasoning_effort: high
  - id: inspect
    label: Inspect
```

PA uses the first applicable value: `--effort`, the selected mode (including the
team's default mode), then the team. Delete a mode's key to inherit the team
setting. With neither key nor flag, PA uses the selected runtime's configured
effort default. If none exists and a pair is not required, PA leaves effort unset. A present but invalid value, including
`null` or an empty string, is not the same as an absent key.

### Always start tracked sessions with a model and reasoning level

Set concrete defaults in PAPC `config.yaml` (or the PA user config):

```yaml
defaults:
  require_tracked_pair: true
  pi_model: openai-codex/gpt-6.2-astra
  pi_reasoning_effort: medium
  claudecode_model: opus
  claudecode_reasoning_effort: medium
  codex_model: gpt-6.3-astra
  codex_reasoning_effort: medium
```

Use native model IDs supported by that installation. Short PA model aliases
are runtime-specific and expand on the PA CLI, not in `defaults.*_model`.
Each field resolves independently. A CLI, mode or team choice beats its
global default; local PA defaults override PAPC defaults for the same field.
If `require_tracked_pair` is true and a selection is missing, the launch stops
before starting a session. With the policy absent, installations that do not
configure a pair retain their previous native-default behavior. None of these
settings changes managed deployment or writes to the native client profile.

**Do not add the key to a strict read-only document profile.** Those profiles
validate the entire file against an allowlist. Leave them unchanged; the
per-launch flag is an alternative only on a tracked route that already accepts
the requested mode. It does not make an ineligible mode runnable.

```sh
# The default analyze mode requests high; inspect inherits medium.
pa run pi --team reasoning-demo --dry-run
pa run claude --team reasoning-demo --mode inspect --dry-run

# Request low for this launch only. Use a Codex model available to your installation.
pa run codex --team reasoning-demo --model gpt-5.5 --effort=low --headless --dry-run
```

A preview writes the usual primer and shows the command, requested level and
source. It starts no runtime, registers no session and makes no worktree lease
or branch change. Remove `--dry-run` to use the same selection on a real launch;
normal launch checks still apply.

## Antigravity tracking and preview

For Antigravity, `pa run agy --dry-run --model carbon --effort xhigh` checks
the selected executable's current model list. Requests for families use the
highest listed effort at or below the requested level, with a notice when it is
lower. Exact model variants require an exact match. The preview shows both the
request and the selection. Applied effort is unverified.

Only Neon, Carbon, Hydrogen, Helium and their supported exact variants can be
selected. Other listed models are ignored, and a removed model matters only to a
request that needs it. A list that PA cannot verify stops the request, and so
does a request without a listed match. With authorized access to the same
working installation, run `agy models` privately to inspect listed IDs. PA
selects only supported variants of the four supported families. A separate query
can differ.

Tracked Antigravity launches use the same model selection. The unscoped default
is Neon with medium effort. Model and effort resolve independently, with
explicit options taking precedence over mode, team, local and external
defaults in that order. An exact listed variant keeps its native effort unless
an explicit effort conflicts, which stops the request. See
[Antigravity tracking, previews and saved usage](agy-controlled-usage.md) for
team launches, native permissions and recovery.

## Native controls and limits

The PA choices are `low`, `medium`, `high`, `xhigh` and `max`. Pick a level your
runtime **and model** support. For Claude Code, Pi and Codex, PA rejects known
mismatches when it has matching runtime and model evidence. With no reliable
level information it passes the valid request as unverified; it never lowers the
request or switches models to make it fit. Antigravity follows the rules in the
section above. Native policy, settings and model restrictions still apply.

| Runtime | Native request | Limits and other native controls |
| --- | --- | --- |
| Claude Code | `--effort <level>` | [Model limits](https://code.claude.com/docs/en/model-config#set-the-effort-level) apply; for example, Opus 4.6 uses `high` in place of `xhigh`. A native environment or organization setting can take precedence. |
| Pi | `--thinking <level>` | Some models offer fewer levels or no thinking. `off` and `minimal` are Pi-only, via native `--thinking` or a native model suffix, not PA YAML or `--effort`. |
| Codex | `-c 'model_reasoning_effort="<level>"'` | [Available levels](https://developers.openai.com/codex/config-reference/) depend on the active model catalog and client. A live launch must advertise support for the configuration switch. PA does not open the native profile or apply a bundled catalog to a custom provider. |

An explicit Codex effort can disable a paired native default model. If PA
cannot verify that the native default will stay the same, select the intended
model with `--model` or the existing `codex_model` setting, or omit the effort
request. A model selected independently this way is passed once. If a
worktree launch cannot identify the same Codex executable before switching
folders, ask the installation owner for an absolute `PA_CXPA_CODEX_BIN` path.

For interactive Pi and Claude Code launches, one effort selector in supported
native arguments after `--` takes precedence over PA YAML. For example:

```sh
pa run pi --team reasoning-demo -- --thinking minimal
pa run claude --team reasoning-demo -- --effort high
```

Use either native or PA effort, not both, even if the values agree. An effort
suffix on a Pi model is also a selector. If a configured model already has a
suffix, use that suffix alone or choose a model without it before adding an
effort request. If `--models` contains effort suffixes and might also select the
startup effort, choose one unambiguous startup model before setting PA effort.
Background launches still reject native argument tails, and Codex still rejects arbitrary
native config overrides. Once the session starts, PA does not reapply the
effort request; native interactive changes remain under the runtime's control.

## Verify the session rather than the launch request

To verify an initial setting, record the requested level from the PA output,
then check the same native session's selected model and effort at its first
turn, before changing either. Record later changes separately.

- **Claude Code:** Check the native [status-line payload](https://code.claude.com/docs/en/statusline)
  for `effort.level` alongside the session and model. This can report a level
  lowered by Claude Code. The native `/effort` control changes the setting.
- **Pi:** Check the native footer's thinking level for the active model, or
  the runtime's `getThinkingLevel()` with the matching model and session. Pi
  can clamp the level, including to `off`. A PA display backed by `PA_THINKING`
  does not establish what Pi applied.
- **Codex:** In the native `/model` picker, inspect the selected model and
  current reasoning effort if your client displays them. Do not confirm a
  different selection to verify the original one.

For background runs use a runtime-owned reading tied to the same session,
model and turn, if the runtime provides one. Otherwise record effective effort
as **unknown**. An argument, configuration value, catalog, preview, completion
status or output length is not a reading of the effective level. Even a
confirmed client setting does not measure the model's internal computation.
