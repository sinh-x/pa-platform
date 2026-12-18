# pa-platform Architecture Notes

## Branch Strategy

- Base branch: `develop`
- Release branch: `main`
- Feature branches: `feature/<ticket>-<topic>`, created from `develop`.
- Do not work directly on `main` or `develop`.
- Merge feature branches into `develop`; merge `develop` into `main` for releases only.
- Hotfixes branch from `main` and merge into both `main` and `develop`.

## Repository Layout

- `packages/pa-core` contains runtime-neutral PA state, CLI, registry, ticket, bulletin, health, codectx, signal, team, and API logic.
- `packages/pi-pa` owns the `ppa` CLI and Pi deployment lifecycle.
- `teams/`, `skills/`, and `completions/` are packaged into the Nix output.
- `docs/` contains repository standards, explanatory material, and examples; it is not active runtime configuration.
- The runtime tool matrix (what works on Pi, Claude Code and Codex, and which ticket covers each gap) is kept outside this repository, in `~/Documents/ai-usage/projects/pa-platform/runtime-tool-matrix.md`. Update it there; do not copy it here.

## Human-Facing CLI Messages

For independently authorized work that designs, changes, or reviews human-facing PPA messages, read and follow [the CLI message standard](docs/cli-message-standard.md). It is the rule owner for success, progress, information/help, warnings, failures, and blockers; this section does not define a competing policy.

Use its agent procedure (§4) and applicable review checklist (§8). Include before/after examples, affected message paths/categories, actual focused check results, and remaining limitations in the change report. Human readability review, structural checks, software tests, and installed verification are separate evidence.

Apply the standard to messages touched by the task, not as a bulk rewrite. Preserve machine-output/exit/stream contracts and existing safety, admission, and audit owners. These repository instructions grant no execution authority, replace no task validation matrix, and do not select an external managed project guide. PAP-246 is documentation rollout only, not the superseded CLI/API implementation.

## Development Checks

Use `corepack pnpm test:routine --list` to inspect affected files and
`corepack pnpm test:routine` for routine development feedback. Keep the full
suite for required review checks and the exact final candidate. See
[selection and coverage](docs/test-suite.md#routine-development).

```bash
corepack pnpm typecheck
corepack pnpm build
corepack pnpm test
corepack pnpm completions
```

Run `corepack pnpm secrets:scan` before committing sensitive workflow changes.

## Release

Use `docs/release-process.md` for version bumping, Nix hash refresh, changelog, and tag flow.
