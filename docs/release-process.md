# Release Process

Use `develop` for integration and `main` for releases.

## Develop Auto Patch Bumps

When a PR targeting `develop` closes as merged, `version-bump.yml` runs `corepack pnpm run bump:ci-patch` and commits only deterministic package version edits back to `develop`. It does not independently wait for or verify CI: the merge/check policy must be enforced before merging. The exact `Version-Bump-Source: PR #NUMBER MERGE_SHA` commit trailer prevents duplicate bumps on reruns, and the merged-PR event prevents a bot-push loop. The serialized job uses the normal GitHub token; do not add a credential merely to trigger workflows on its push.

The auto bump path is intentionally not a release path. It does not generate a changelog, create a release commit, create a git tag, or push tags.

The CI helper updates `package.json`, `packages/pa-core/package.json` and `packages/pi-pa/package.json` together. It does not edit `pnpm-lock.yaml` or `flake.nix`; Nix package builds read the top-level package version from `package.json`, so an auto patch bump changes the derivation version without requiring a `pnpmDeps.hash` refresh unless dependency or lockfile content changes separately.

## Ticket-Local Build Labels

These dated sections preserve the labels, manifest counts and observations from their original releases. The current candidate has `package.json`, `packages/pa-core/package.json` and `packages/pi-pa/package.json`; the retired `runtime-host` package is not part of current builds.

The PAP-318 integration candidate restores plain **`0.1.174`** across the four
shared manifests, matching origin/develop `407a87047fdf801b7fecc44a06687c232bbc37a2`
observed on 2026-11-19. Sinh reported the trial working well and explicitly
requested PR merge into develop and ticket/session closure. This records operator
feedback and integration direction, not agent-verified exact installed provenance
or production PAPC enablement. The labelled `3316758` trial and existing installed
artifacts are unchanged; normal develop auto-patch versioning resumes after merge.

The PAP-318 worktree trial label is **`0.1.174-pap318.1`** across the four shared
manifests, selected by the operator for build identification. `runtime-host`
remains independently versioned. Build from the clean exact label commit and
verify `packageVersion` and `sourceSha` in
`share/pa-platform/review-runtime-provenance.json` separately from the readable
label. This version-only change does not install or activate a package, enable
PAPC profiles, retry a live ticket, create a release/tag, or establish installed
qualification or human acceptance. Config pins, dependencies, lockfile and Nix
dependency hashes are unchanged. Restore the current plain develop version before
normal integration. PAP-318 source/process evidence remains in the
[implementation report](../plans/2026-11-18-PAP-318-pi-primer-file-transport/phase-4-evidence.md).

The PAP-316 follow-up integration candidate restores plain **`0.1.176`** across
the four shared manifests, matching fetched origin/develop `07e4289`. Sinh
explicitly requested PR merge into develop and source-work wrap-up, leaving UAT
and full verification for later. This records the integration decision, not a
full acceptance pass. The installed `0.1.176-pap316.2` trial remains unchanged;
no reinstall, configuration activation, native handoff effects or worktree return
is performed by the version restoration. Deferred qualification and actual
source/installed observations remain in the [recovery contract](PAP-316-recovery-contract.md).

The preceding rebased PAP-316 follow-up worktree trial label was
**`0.1.176-pap316.2`** across the four shared manifests, at Sinh's request for
self-managed installation/testing. The seven unmerged follow-ups were rebased
onto fetched origin/develop `07e4289e74bded49304c435f652010146562b9ee`
(0.1.176), retaining its PAP-318 profile/primer and PAP-315 Herdr changes.
The already-integrated PAP-316 source delivery was not replayed a second time.
The pre-rebase `0.1.173-pap316.2` candidate `0d820fb` remains available at
`backup/PAP-316-before-rebase-0d820fb`; its prior results remain historical.
Build the clean exact rebased commit and verify its actual `sourceSha` separately
from the readable version. `runtime-host` remains independently versioned.
No installation, configuration selection/activation, dependency/config-pin/Nix
hash change, tag, push, merge or PAP-316 acceptance follows. Full final-candidate
regression, independent review and installed/client/browser/human qualification
remain open; see [the recovery handoff](PAP-316-recovery-contract.md).
Restore the current plain develop version before eventual source integration.
The `.1` trial and prior integration notes below are historical, not the current
worktree label.

The earlier PAP-316 source integration candidate restored plain **`0.1.173`** across the
four shared manifests to match current develop and retain its normal auto-patch
flow. The separately installed `0.1.173-pap316.1` trial and its provenance remain
unchanged. PAPC-092 is the companion for the remaining Analyst configuration,
resource closure, installed-pair qualification and separately authorized
future-start adoption; PAPC-090 retains workflow ownership. Source integration
is not full AC acceptance, configuration activation or a Builder change.

The earlier PAP-316 worktree trial label was **`0.1.173-pap316.1`** across the four shared
manifests, set at the operator's request for installation identification. A
separately rebuilt/selected CLI must display `ppa 0.1.173-pap316.1`; verify
`packageVersion` and the exact clean label commit's `sourceSha` in
`share/pa-platform/review-runtime-provenance.json` as well. `runtime-host` stays
independently versioned. This label does not install or activate the requirements
workflow, change the PAPC pin/dependencies/Nix dependency hash, create a release
or tag, or close the remaining installed/CI/browser/human qualification in the
[PAP-316 report](../plans/reports/implementation-261118-pap316-requirements-handoff.md).
Builder changes remain deferred. Restore the current plain develop version
before normal integration; existing installations are unchanged by this edit.

The PAP-302 **source integration candidate** restores plain **`0.1.166`** across
the four shared manifests for develop's normal auto-patch flow. It pins merged
PAPC-087 config `504a8dcc333fec6169b4b0242718bcbc3773ccff` after strict source
compatibility reconciliation. The installed `.2` trial is unchanged. This is
partial default-off source integration, not completed/activated automation or
exact installed/UAT acceptance; see
[PAP-302 reconciliation and complete source coverage](PAP-302-config-reconciliation.md).
The historical trial reference follows.

The current PAP-302 r003 worktree trial label is **`0.1.166-pap302.2`** across
the four shared manifests, after the operator-requested rebase onto develop
`e1bfd8901a11ba726ad96bdabc8e810ff795b107` and explicit `.2` request. A separately
rebuilt/selected PPA must show `ppa 0.1.166-pap302.2`; `runtime-host` remains
independently versioned.
This is an identification label for the operator's drgnfly trial, not completion
of PAP-302, native delegation/activation, a release/tag or installed qualification.
Use the clean exact label commit and verify both `packageVersion` and `sourceSha`
in `share/pa-platform/review-runtime-provenance.json`, not a dirty/path-derived
source. The rebase retains develop's PAP-298 Nix/lock updates intact; the label
adds no dependency, config-pin or dependency-hash changes. Installation is
separate, and the earlier `0.1.165-pap302.1` artifact is not relabelled. Restore
the ordinary current develop version before normal integration. Rebase
preservation and trial checks are recorded in
[PAP-302 r003](PAP-302-r003-implementation.md#latest-rebase-and-current-drgnfly-trial).

The PAP-292 local-source security follow-up uses **`0.1.161-pap292.1`** across
`package.json`, `pa-core` and `pi-pa`, at the operator's request for
an identifiable test install. A separately rebuilt PPA must display
`ppa 0.1.161-pap292.1`. `runtime-host` remains independently versioned. See
[local-source content security](local-source-content-security.md) for scope and
source-test results. This does not install, activate or qualify an artifact, alter
config pins/dependencies/Nix hashes, redact historical transcripts, or complete
PAP-292. Use the clean exact label commit for packaging and verify its actual
`sourceSha` separately from this readable version. The integration candidate
restores plain **0.1.161** across the four shared manifests for the normal develop
auto-patch flow; the installed labelled trial remains unchanged. Its bounded
installed smoke and explicit provenance limitation are recorded in
[PAP-292 validation](PAP-292-validation.md#installed-follow-up-and-integration-disposition).

For an explicitly approved worktree-only build label, update the same four manifests together. The PAP-271 operator-selected development build used `0.1.153-pap271.1`, displayed by `ppa --version` and used as the Nix package version. Its integration candidate restores the plain `develop` version for the normal auto-patch flow; the installed development build retains its readable label. Rebuilding/selecting the package is still required; editing source manifests does not change an existing installation.

The PAP-273 native-confirmation/branch-inspection follow-up trial label is `0.1.158-pap273.6`, set across the same four manifests. It supersedes `.5` for this worktree's next separately selected test installation; installed `.5` is not changed by source edits. New `pa-document-confirmation/v3` opt-in and retained-profile boundaries are documented in `PAP-273-native-confirmation-follow-up.md`. Build from the clean exact label commit and check both `packageVersion` and its `sourceSha`, not a dirty/path-derived source. This suffix is not installed qualification, config activation, acceptance, release/tag or a dependency-hash change.

The earlier PAP-273 process-amendment trial label is `0.1.158-pap273.5`, set across the same four manifests for operator Nix test installation. Expect `ppa --version` to display `ppa 0.1.158-pap273.5`; verify `packageVersion` and the exact clean label commit's `sourceSha` in `share/pa-platform/review-runtime-provenance.json` as well. This is a label-only change: no build/install/activation, config-pin or dependency-hash refresh, release/tag, or acceptance is implied. The partial implementation and qualification limits remain in `PAP-273-process-amendment.md`. Restore plain `0.1.158` before normal develop integration, reconciling any newer develop version then.

The earlier PAP-273 labelled trial is `0.1.154-pap273.4`, committed at `2f2deccfea37364dadc36be1e497db3f94efbbcb` across those same four manifests (superseding `.1`–`.3`). Its integration candidate restores plain `0.1.154` for the normal `develop` auto-patch flow; this does not change the installed trial or transfer its qualification. `packages/runtime-host` remains independently versioned. See `PAP-273-integration-status.md` for retained installed-provenance and UAT gaps.

The PAP-277 worktree trial label is `0.1.155-pap277.1`, set across those same four manifests for operator trial installation and PAPC development. This label does not resolve the retained full-suite timeout or establish installed-pair, foreground-agent, CI or human-UAT acceptance; see `PAP-277-qualification.md`. Use the clean version-label commit as the exact candidate SHA when building and verifying the trial. The PAP-277 integration candidate restores plain `0.1.155` across the same four manifests for the normal `develop` auto-patch flow; the historical trial and its qualification are not changed.

The PAP-283 worktree trial label is `0.1.156-pap283.1`, set across those same four manifests for operator trial installation. `ppa --version` must display `ppa 0.1.156-pap283.1`; Nix also uses this label in the package name. `packages/runtime-host` stays independently versioned. Build the clean exact label commit, not a dirty/unversioned path. This version-only change does not alter dependency/lockfile/Nix hashes, resolve the still-pending PAPC opt-in pairing, or grant installation/activation or product acceptance.

The PAP-289 integration candidate restores plain `0.1.160` across the four shared
manifests for the normal develop auto-patch flow. Operator acceptance follows the
actual `d-fbce8c` native supplied-page read; evidence boundaries are recorded in
[PAP-289-integration-status.md](PAP-289-integration-status.md). The historical `.5`
trial and its provenance are not changed by integration or a later auto bump.

The PAP-289 worktree trial reference label was `0.1.160-pap289.5` across the four
shared manifests, selected by the operator for installation identification of the
[fixed curl/Python workflow](public-web-curl-python.md). Expect a separately rebuilt
CLI to display `ppa 0.1.160-pap289.5`; verify its exact clean source commit and worker
manifest as well. `runtime-host` is unchanged. The preceding exact-source `.4`
package attempt timed out; no `.5` package, installation or acceptance is implied.

The preceding PAP-289 worktree reference label was `0.1.160-pap289.4` across the four
shared manifests. It implements the operator-selected
[public-response content policy](public-web-source-policy.md), preserving local-file
and supplied/redirect URL protections. Expect a separately built source CLI to
display `ppa 0.1.160-pap289.4`. It retains the `.3` repair for composite provider IDs;
the previous `.2` label followed source reader enablement in
`303106e62abbdf1fe9d5e035a42df7328c817bd5`. `runtime-host` remains independently versioned.
Reader enablement and the clean exact-Git build/provenance recipe are documented in
[mode-capabilities.md](mode-capabilities.md#current-enablement-and-packaging--d-b08f19).
Use the new clean label commit as the exact build revision; `.4` is not an installed
artifact, qualification/UAT pass, release/tag or config-pin/dependency-hash change.
The installed `.3` trial is unchanged. The following historical label-only record
predates enablement; its outstanding-policy/gate statements describe that earlier
checkpoint, not the new source candidate.

The PAP-289 worktree trial label is `0.1.160-pap289.1`, set across the same four manifests at the operator's request so a separately installed worktree build is identifiable. Expect `ppa --version` to display `ppa 0.1.160-pap289.1`; verify `packageVersion` and the clean label commit's exact `sourceSha` in `share/pa-platform/review-runtime-provenance.json` as well. `packages/runtime-host` remains independently versioned. This label does not enable the staged public reader or complete PAPC composition, egress/retention approval, independent review/CI, installed qualification or human UAT. No installation, config-pin, dependency/lockfile/Nix hash, release/tag or rebase change follows from this version-only update. Restore the current plain develop version before integration; the requested updated-develop rebase remains outstanding.

The PAP-283 integration candidate restores plain `0.1.156` for the normal `develop` auto-patch flow. The historical labelled artifact remains bound to `e8602d710be6faae65a81e99014c825e91058164`; neither integration nor a subsequent auto bump changes that installed trial or transfers its qualification.

After separately installing the labelled artifact, run the following to compare the selected installed package with that exact trial commit (not a moving branch HEAD):

```sh
ppa --version
python3 - <<'PY'
import json, pathlib, shutil
expected = 'e8602d710be6faae65a81e99014c825e91058164'
root = pathlib.Path(shutil.which('ppa')).resolve().parent.parent
metadata = json.loads((root / 'share/pa-platform/review-runtime-provenance.json').read_text())
assert metadata['packageVersion'] == '0.1.156-pap283.1', metadata
assert metadata['sourceSha'] == expected, metadata
print(json.dumps(metadata, indent=2))
PY
```

The readable label distinguishes this trial; `sourceSha` verifies the precise commit. Later trial source changes require a fresh exact build/provenance check (and a new suffix for another operator-selected trial). Restore the ordinary version before integration as with the previous ticket-local builds. This check is identity verification, not the full installed document-package qualifier or human UAT.

This prerelease suffix is an operator-readable label, not a release, tag, activation approval, or replacement for exact source/module provenance required by qualification. Do not run the manual release script to set it. Reconcile the worktree-only version before integration into the normal `develop` auto-patch flow. No lockfile or Nix dependency-hash refresh is needed for a version-only change.

## Manual Release

Manual releases are the boundary for publishing from `main` and creating tags.

1. Merge coordinated config changes into pa-platform-config `develop` before the consuming platform change.
2. Check out the commit pinned by `.pa-platform-config.sha`, keep it clean, fetch `origin/develop`, and set `PA_PHASE5_CONFIG_ROOT` to that checkout.
3. Run `corepack pnpm verify:paired-config -- --require-origin-develop` and `corepack pnpm test:paired`. The gate requires the exact SHA, a clean checkout, 9/9 active teams, 58/58 valid modes, no legacy or invalid pairs, the 6/6 builder-exclusive + 11/11 requirements-read-only + 41/41 other non-locking admission matrix, the direct registered-checkout/no-worktree contract, and config-first ancestry.
4. Merge approved feature branches into `develop` and complete any expected auto patch bump commits there.
5. Run `corepack pnpm typecheck`, `corepack pnpm build`, and `corepack pnpm test`.
6. Check Claude Code prices: compare `packages/pa-core/src/usage/claude-prices.json` with Anthropic's published list prices (the `source` URL in that file). If a rate changed or a model was added, edit the rates, set `effectiveDate` to the day you checked and update the `source` note, in a normal PR. If nothing changed, still set `effectiveDate` to the day you checked. `usage daily` prints this date and warns once it is more than 90 days old; nothing fetches prices automatically.
7. Pick version bump level from committed changes.
8. Run one of:
   ```bash
   corepack pnpm bump:patch
   corepack pnpm bump:minor
   corepack pnpm bump:major
   ```
9. Review generated changelog if `git-cliff` is available. The manual script also refreshes `flake.nix` `pnpmDeps.hash` when `pnpm-lock.yaml` changed.
10. Confirm the release commit and annotated tag were pushed by `scripts/dev/version_bump.sh`.
11. Merge `develop` into `main`.

Use `corepack pnpm bump:refresh-hash` when only the Nix dependency hash needs to be refreshed outside a version release.

## PAPC Hook Releases

A PA release never selects or approves a PAPC hook release. The hook release
owner does that with [separate commands](pap-463/hook-releases.md).

Before you publish PA, run the Nix smoke with the approved PAPC archive in
`PAP463_D02_ARCHIVE`. The result must say `hook-smoke closures=4/4`. The value
`0/4` means that nobody tested the hooks with this package.

A new PA build has new file digests or a new store path. An installation that
uses hooks needs an activated release record for that build before it switches
packages. Without one, new sessions start with native permissions and a warning.
Keep the previous output until its sessions end. See [how to keep it](pap-463/hook-releases.md#keep-the-earlier-pa-package).

## CI Expectations

See [CI reliability and check delivery](ci-reliability.md) for event coverage,
bounded provisioning, required-check recommendations and attributable infrastructure
exceptions. Neither a draft PR nor an operator exception turns failed or incomplete
checks into passes.

CI verifies PAP-owned typecheck, build, code tests, pairing-contract fixtures,
generated completions, Fish syntax and completion timing. It checks out only this
repository and requires no operator-configuration repository or access token. The
pairing fixture lane exercises repository-owned disposable test data; it does not
fetch or validate an external checkout.

`CI / test` runs one of two code suites, chosen from the event:

- `develop` integration (`pull_request` targeting `develop`, or a push to
  `develop`) runs the selected fast suite (`pnpm run test:develop-fast`). The
  deferred code inventory is **not** run there and is not certified by it.
- The release lane (`pull_request` targeting `main`, or a push to `main`) keeps
  the full code inventory (`pnpm run test:code`, 49m30s observed on PR #250).

The job id and check context stay `test` for both lanes. Before merging a release
PR to `main`, confirm the run actually executed the full lane; a green
`develop`-lane result does not satisfy the release gate. See
[CI test lanes](fast-ci-gate.md) for the matrix, deferred-coverage obligations and
retained risks.

A green hosted run is not proof of compatibility with an actual selected
operator configuration. Exact operator-local configuration pairing and real
installed/foreground/browser/human qualification remain separate evidence; they
are not silently passed or waived by this CI change. PAPC-092 owns the outstanding
Analyst configuration integration and qualification follow-up.

Version tagging remains an explicit manual release step so package version, changelog, Nix hash refresh, release commit, annotated tag, and tag push happen together through `scripts/dev/version_bump.sh`.

## Timestamp Policy

All persisted timestamps must be UTC ISO 8601 strings with a `Z` suffix. Use `nowUtc()` for writes, `parseTimestamp()` for reads, and `formatLocal()` / `formatLocalShort()` only at display boundaries so CLI output renders in the host local timezone with an explicit offset.

## Registry Rollback Note

Schema v9 introduces the `evaluator_ratings` table and related indexes. If you must downgrade a local registry DB from schema v9 to v8, drop `evaluator_ratings` and its related indexes before running with v8 binaries.
