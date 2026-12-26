# Sanitization And File Input Policy

> Date: 2026-04-30
> Status: current-state documentation and policy
> Scope: `pa-core` CLI/API validation, Pi adapter redaction, ticket file inputs, doc refs, and Signal sensitive routing.

This document records the current sanitization and file-input behavior in `pa-platform`. The goal is to protect model prompts, logs, API file reads, and workflow state without adding unnecessary friction to trusted local CLI workflows.

## Summary

`pa-platform` currently uses several targeted safety mechanisms instead of one shared sanitization layer:

- Deploy request validation rejects malformed deploy fields before execution.
- Agent API document/folder/image routes sandbox user-provided paths to `~/Documents/ai-usage`.
- Activity and Pi activity summaries redact common secret indicators and truncate output.
- Signal note routing classifies obvious sensitive text before normal workflow routing.
- Local CLI file inputs such as `ppa deploy --objective-file` and `ppa ticket comment --content-file` are trusted local convenience inputs: their paths are not sandboxed, but sensitive filename, path, and content guardrails run before the input is accepted.

`--objective-file` remains supported for local workflows, but files whose contents become model-visible prompt content must pass sensitive filename, path, and content guardrails first.

## Current Deploy Workflow

`ppa deploy` is split between shared `pa-core` command parsing and the Pi adapter runtime hook.

1. `packages/pa-core/src/cli/core-command.ts` parses `ppa deploy` arguments.
2. If `--objective-file <path>` is passed, the CLI checks the resolved path and basename before reading, then checks file contents before accepting them as the deploy `objective` field.
3. Inline `--objective <text>` values are checked for sensitive content before deploy execution.
4. `packages/pa-core/src/deploy/control.ts` validates the deploy request fields.
5. `packages/pi-pa/src/deploy.ts` generates the Pi deployment primer and writes it to `~/Documents/ai-usage/deployments/<deploy-id>/primer.md`.
6. The Pi adapter launches or resumes the runtime using that primer.

For API deploys, `packages/pa-core/src/agent-api/routes/deploy-control.ts` accepts JSON request bodies and runs the same deploy request validation. The API does not accept an `objectiveFile` field, so remote API callers cannot ask the server to read an arbitrary objective file through deploy control.

## Objectives In Tracked Runs

A tracked run (`pa run`, `ppa run`, `cpa run`) passes the operator's `--objective` text on literally. Every copy in the primer keeps the text as typed, on Pi, Claude Code, Codex and agy, with or without a team.

- PA does not replace command names, `<runtime-adapter>`, `{{TICKET_ID}}` or tool names in the objective. Text that looks like a deployment context field stays text and does not change the real field.
- PA can trim blank space around the objective.
- There is one exception. In a Pi or Claude Code team primer, a line outside code that is an `## Additional Instructions` heading becomes `### Additional Instructions`. Fenced code and lines indented by four or more spaces are left alone. The primer needs exactly one such heading of its own.
- A Pi or Claude Code team with a required `instruction` file can refuse to start when the objective leaves a code fence or HTML comment open. PA reports the problem and does not change the text.
- Configured guidance still adapts to the runtime and the ticket. This covers team and mode objectives, roles, guides, skills and tool reference text.
- `pa run` adds no PA length or content check to the objective. `pa run agy` has its own check: it refuses an objective over 64 KiB or with a null character.

This rule does not cover managed `deploy`. The checks below still apply there, and `packages/pa-core/src/deploy/control.ts` still strips some characters from the objective. PAP-426 tracks the removal of managed `deploy`.

## Existing Checks

| Area | Location | Current behavior |
|---|---|---|
| Deploy field validation | `packages/pa-core/src/deploy/control.ts` | Validates `team`, `mode`, `repo`, `ticket`, provider/model names, `resume`, `timeout`, and objective content. |
| Objective content validation | `packages/pa-core/src/deploy/control.ts` | Rejects objectives over 10000 characters and strips control characters plus `$`, `;`, `&`, and backslash. Markdown structure characters `|`, backticks, `<`, and `>` are allowed. |
| Objective file path handling | `packages/pa-core/src/cli/core-command.ts` | Resolves local paths without API-style sandboxing; sensitive filename, path, and content guardrails block before deploy execution. |
| Ticket comment file input | `packages/pa-core/src/cli/commands/ticket.ts` | Resolves local paths without API-style sandboxing; sensitive filename, path, and content guardrails block before comment creation. |
| Agent API path sandbox | `packages/pa-core/src/agent-api/utils/sandbox.ts` | Ensures API document/folder/image paths resolve inside `~/Documents/ai-usage`. |
| API documents/images | `packages/pa-core/src/agent-api/routes/documents.ts` | Reads only after sandbox validation. |
| Activity summaries | `packages/pa-core/src/activity/index.ts` | Masks token/secret/password/key indicators, bearer tokens, `sk-*`, sensitive file paths, and truncates event bodies. |
| Pi activity summaries | `packages/pi-pa/src/adapter.ts` | Masks secret-looking stream text and truncates stream bodies. |
| Signal sensitive routing | `packages/pa-core/src/signal/sensitive.ts` | Detects seed phrases, SSH public keys, bot-token-like values, and `sgnl://` links as sensitive. |
| Ticket doc refs | `packages/pa-core/src/tickets/doc-ref.ts` | Resolves relative paths under `~/Documents/ai-usage`; absolute paths and URLs are allowed as stored references. |

## Trust Boundaries

Different inputs need different rules because they have different trust boundaries.

| Boundary | Examples | Recommended posture |
|---|---|---|
| Local trusted CLI input | `--objective-file`, `--content-file` | Allow local files, but block obvious sensitive paths/content when the contents enter model-visible prompts or persisted workflow comments. |
| Remote/API path input | `/api/documents?path=...`, `/api/images?path=...` | Require sandbox validation before file reads. |
| Model-visible prompt content | deploy objectives, generated primers, injected memory docs, mode objectives | Validate size/characters and block or warn on likely secrets. |
| Logs/activity/registry summaries | activity JSONL, Pi activity summaries, registry events | Always redact and truncate. |
| Persistent references | ticket `doc_refs` | Prefer ai-usage-relative paths; support URLs explicitly; avoid absolute local paths unless there is a deliberate reason. |

## Recommended Policy

The policy is permissive for trusted local CLI use and strict for remote/API reads.

| Input type | Policy |
|---|---|
| `ppa deploy --objective-file` | Keep allowed. It is a useful local workflow for multi-line objectives and should not be repo-only or ai-usage-only by default. |
| `ppa ticket comment --content-file` | Keep allowed, with the same local-trusted posture. |
| API path inputs | Keep strict sandboxing to `~/Documents/ai-usage`; do not allow arbitrary absolute file reads through API routes. |
| Model-visible file contents | Apply guardrails against obvious secret files and obvious secret content before sending to a model. |
| Activity and stream summaries | Continue redacting and truncating; keep these checks independent from deploy validation. |
| Doc refs | Encourage relative ai-usage paths in docs and examples; treat absolute paths as local references that may not be readable through API document routes. |

## Recommended Guardrails For CLI File Inputs

For local file inputs whose contents may enter model context or persistent workflow state, prefer guardrails over hard sandboxing.

Optional local custom filename, path, and content patterns are loaded from `~/.config/sinh-x/pa-platform/sensitive-patterns.yaml`. Keep custom patterns local-only and out of repository docs, tests, fixtures, logs, output, and errors.

Guardrails reject obviously sensitive file paths before reading when feasible. Built-in defaults cover generic sensitive filename and path shapes such as:

- `.env`, `.env.*`
- `.npmrc`, `.pypirc`, `.netrc`
- `.ssh/id_*`
- `credentials*.json`
- `secret*.json`, `secrets*.yaml`, `secrets*.yml`
- `*token*.json`
- `*api-key*.json`, `*api_key*.json`

Guardrails reject obvious sensitive content after reading, before the content is accepted:

- Seed phrases.
- SSH private or public key material.
- Bearer tokens.
- `sk-*` style provider keys.
- Bot/API token patterns matching Signal sensitive routing.
- Assignment-style `api_key`, `access_token`, and `secret_key` values.

Non-interactive `ppa` commands fail closed with a clear, non-revealing error.

## Why Not Sandbox `--objective-file` By Default

`--objective-file` is a local operator command, not a remote file-read API. Sandboxing it to the repo or `~/Documents/ai-usage` would prevent legitimate low-friction workflows such as drafting an objective in `/tmp`, another project checkout, or a notes directory and passing it directly to `ppa deploy`.

The better tradeoff is:

- Keep local file convenience.
- Block known-dangerous filenames and content patterns.
- Clearly document that objective file contents are sent into the generated primer and may be visible to the model runtime.
- Keep remote/API file reads sandboxed.

## Known Gaps

| Gap | Risk | Recommended action |
|---|---|---|
| Local custom patterns are private operator config | Publishing private patterns would disclose local detection logic. | Keep custom patterns only in `~/.config/sinh-x/pa-platform/sensitive-patterns.yaml`; do not copy them into tracked docs, code, tests, fixtures, logs, output, or errors. |
| Doc refs can store absolute local paths | CLI can record references that the API document route will not serve because of sandboxing. | Prefer docs/examples that use ai-usage-relative doc refs; optionally warn on absolute non-URL doc refs. |
| Redaction patterns are duplicated | Activity and Pi activity redaction use similar but separate pattern lists. | Consider a shared redaction utility if patterns diverge or more sinks are added. |

## Implementation Notes

Implementation should stay small and preserve existing trust boundaries:

- Use the shared guarded local text-input helpers for `--objective-file`, inline `--objective`, and `--content-file`.
- Keep API sandboxing unchanged.
- Keep activity/stream redaction unchanged unless adding a shared utility is part of the same scoped task.
- Add tests for allowed normal files and rejected sensitive-looking files.

Suggested acceptance checks:

- `ppa deploy <team> --objective-file objective.md --dry-run` accepts a normal objective file.
- `ppa deploy <team> --objective-file .env --dry-run` fails with a clear sensitive-file error.
- `ppa ticket comment <id> --content-file note.md --author builder/team-manager` accepts a normal comment file.
- `ppa ticket comment <id> --content-file credentials.json --author builder/team-manager` fails with a clear sensitive-file error.
- Agent API document routes continue to reject paths outside `~/Documents/ai-usage`.
