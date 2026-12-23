# Test suite catalogue and timings

PAP-410 retires the PPA automatic waitlist and the requirements-document, native handoff, and local-review entry points. Keep tests for the shared ticket and registry owners, historical Planned/Actual readback, document validation and readers, and selected session guards. A file with `document`, `handoff`, or `auto` in its name is not by itself a removal candidate.

## What the suites protect

| Area | Representative files (package-relative) | Disposition |
| --- | --- | --- |
| Retired waitlist and native document entry points | Former Pi `auto-*`, `handoff-native.test.ts`, `document-native.test.ts`, `local-review-server.test.ts`; Core `agent-api-local-review.test.ts` | Removed with their owners. CLI help, completions, API routes, and tool composition test that the entry points are absent. |
| Historical documents and ticket ownership | Core `document-package.test.ts`, `document-handoff-contract.test.ts`, `ticket-handoff-intent.test.ts`, `ticket-branch-observation.test.ts`; Pi `pi-planned-actual.test.ts` | Keep. These cover stored references, exact-match provenance, and existing ticket and branch owners. No migration or ticket rewrite. |
| Current deployment, repository ownership and recovery | Core `repository-admission.test.ts`, `builder-session-lease.test.ts`; Pi `pi-deploy.test.ts`, `pi-treehouse.test.ts`, `ticket-recovery.test.ts` | Keep. Measure launch, worktree, ownership, and recovery boundaries separately from installed or human review. |
| JSON workflow, decisions and native phase reporting | Core `workflow-owner-integration.test.ts`, `phase-report.test.ts`; Pi `pi-workflow-runtime.test.ts`, `pi-planned-actual.test.ts` | Keep. The JSON workflow runtime and PAP-406's Manager changes are separate work. |
| Source tools, artifact guards, and protocol contracts | Core `artifacts/__tests__/session.test.ts`, `interactions-catalogue.test.ts`, `source-content-security.test.ts`; Pi `mode-capability-session.test.ts`, `pi-extension-composition.test.ts` | Keep. Disposable source fixtures exercise bounds; they are not installed or human evidence. |
| Claude Code adapter and root checks | `claudecode-pa/src/**/*.test.ts`, Pi `scripts/**/*.test.mjs`, root driver and implementation-boundary tests | Keep and run independently of a prior workspace failure when qualifying a candidate. |

## Routine development

Use `corepack pnpm test:routine --list` to inspect coverage, then `corepack pnpm test:routine` for feedback. Use `--since <ref>` to measure changes from a specific commit. By default Git compares HEAD to its merge base with local develop, then adds staged, unstaged and untracked paths. Moves include both paths. Use a quiet checkout since the build and Pi bundle write shared files.

- An adapter change selects its own package and source tests mentioning its package name. A Core change selects all four packages. A change to a path listed in `packages/pa-core/src/interactions/source-inventory.json` adds tests reading that manifest. The manifest itself selects only its readers, so renewing a hash keeps an adapter fix small.
- Root drivers, the implementation boundary and Pi scripts always run after the workspace build. Pi validation and ordinary bundling precede Pi scripts. For Pi source selection, the runner then bundles pi-vimmode and proper-base, finishes all source files, restores the ordinary bundle and verifies its digest. Run `corepack pnpm --filter @pa-platform/pi-pa bundle:extensions` and inspect generated files if restoration fails.
- The coverage table marks the whole files deferred for managed deploy (PAP-426) and Pi-native Manager (PAP-415). Editing a member test, a declared feature source or a direct relative import of a member selects the entire group. Indirect imports can escape this rule. Mixed suites including ticket administration and analyst workflows stay in routine coverage. Manual integration follows ordinary package selection and requires the native toolchain.
- Unknown paths including scripts, lockfiles and packaging, an empty diff or Git errors select everything, including both groups. A new package or stale inventory entry requires updating the inventory first.
- The default is half the available CPUs rounded down, at least one and at most eight. Set `--jobs 1` for inventory order. With more workers the longest known files start first. Each runs in a disposable environment with a ten-minute limit. File failures allow other files to finish. Failed prerequisite stages leave later work unrun. Interrupts stop admission and trigger cleanup.
- Use `corepack pnpm --silent test:routine` for JSON lines on stdout. Stage output goes to stderr. File rows carry outcomes and case counts when available. Missing counts mean no complete report arrived. Keep the output to compare runs. A deferred file has no pass result.

### System Pi and editor fixtures

This branch includes the system Pi changes from PAP-448 through `e93e0f5`. PPA discovers the runtime on `PATH`. A source run still builds the two editor fixtures because the extension tests import those generated factories. Restoration checks the extension outputs. It says nothing about which Pi executable is installed.

| Change | Coverage to expect |
| --- | --- |
| Pi adapter, launch or resume code | Pi package selection, including system launch, legacy record rejection, original-session checks and the PAP-167 retry harness. Changes to the adapter also select managed deploy tests through their direct import. |
| Manifest-listed Codex launch code and its refreshed hash | All Codex files and both Core interactions readers. Pi script tests still run with ordinary editor settings. |
| Flake, lockfile, Nix smoke or root helper | Full fallback, including manual and retiring entries. Run the separate installed checks required by the release process. |

The root driver `system-pi.test.mjs` checks file selection for launch and packaging changes. The former host interface and event-counter prototypes retired in PAP-448. The Manager owner and ordinary suites now cover refusal of protected launches on system Pi, so both stay in routine Pi and Core runs. Only the roster and startup suites remain in the PAP-415 group. Keep the selected-launch grammar and resume tests while the adapter still validates old records. The former private-host qualification is outside this inventory. Use `scripts/nix-store-output-smoke.sh` for installed closure, discovery and ABI evidence.

### When you need the complete suite

Run `corepack pnpm test` before first review, on the exact final candidate, before release, after fallback and for changes to retiring features. Keep all required review-fix, integration, installed and release checks. The Builder Manager guide requires a complete run after every accepted fix until its owner changes the rule under PAPC-137. The review-fix guide asks for affected checks. A routine result cannot waive the stricter rule.

`corepack pnpm test` runs the complete inventory, including manual and retiring files. Preview it with `--list`. The pool defaults to half the available parallelism rounded down, with at least one worker and at most eight. Set a positive worker count with `--jobs`, for example `corepack pnpm test --jobs 2`. After the pool finishes, nine files run one at a time when selected. This adds their combined duration to the pool time without changing coverage or deadlines.

The original four are Core’s `document-reader-worker.test.ts` and Pi’s `pi-background-runner.test.ts`, `pi-deploy.test.ts` and `pi-native-host.test.ts`.

Across two eight-worker runs on `68cd156`, four more Pi files had failures. In isolation, `builder-phase-intake.test.ts` passed all 24 cases, `herdr-exit-cleanup.test.ts` all 52, `local-source-security.test.ts` all 24 and `pi-context-ticket.test.ts` all 8. On `3f45701`, all 108 cases in those four files passed after the pool.

In that same run on `3f45701`, case 1 of `pi-template-cli.test.ts` failed after 165.46 seconds in the eight-worker pool. It passed alone with the same limits. Running these five files after the pool reduces contention. The timings do not identify the failed assertion or establish the cause.

`test:run:parallel` is an alias for the default. Use `corepack pnpm test:serial` for the original isolated chain with its Core build. Setting `--jobs 1` keeps the new runner and limits its pool to one worker.

### Optional comparison with the serial fallback

Use a clean commit in a quiet checkout. Build the workspace first and keep logs outside the repository. The comparison checks stage receipts, file sets and exit status. Investigate failures in isolation before changing the serial-only list.

```bash
(
logs=$(mktemp -d) || exit 1
echo "Trial logs in $logs"
candidate=$(git rev-parse HEAD) || exit 1
same_checkout() {
  test "$(git rev-parse HEAD)" = "$candidate" &&
    changes=$(git status --porcelain) && test -z "$changes"
}
record_run() {
  local log=$1 status=0
  shift
  local start=$SECONDS
  same_checkout || return 1
  "$@" >"$log" 2>&1 || status=$?
  printf '\nHEAD %s\nWALL %s\n' "$candidate" "$((SECONDS-start))" >>"$log"
  same_checkout || return 1
  printf '\nEXIT %s\n' "$status" >>"$log"
  return "$status"
}
same_checkout && corepack pnpm build &&
record_run "$logs/serial" env npm_config_script_shell="$PWD/scripts/dev/record-serial.sh" corepack pnpm test:serial &&
record_run "$logs/pool" corepack pnpm test --jobs 8 &&
node scripts/dev/compare-test-runs.mjs "$logs/serial" "$logs/pool"
)
```

## Choose a lane

| Lane | Use | Scope |
| --- | --- | --- |
| `corepack pnpm test:local pi-pa --file src/__tests__/pi-todo.test.ts` | Single-file iteration or timing | Source runner with isolated state. Use `pa-core` or `pi-pa`; paths are package-relative. Use `--lane full` for manual-only files. |
| `corepack pnpm test:develop-fast` | Everyday check before integration | Root drivers, seven Core source entries, Pi script tests, four Pi entries and Codex source tests. `--list` shows selection without execution. |
| `corepack pnpm test:code` | Broad code regression / release CI lane | Core and Pi code entries including portable replacements, plus Codex source tests, not the manual or installed gate. |
| `corepack pnpm test` | Complete root gate | Root drivers and parallel workspace files, including manual source entries. To see all package outcomes, also run each package's `test` entry independently even on a prior failure. |

Use the build, Pi bundle, isolation and cleanup steps in [Local regression feedback](local-regression.md). See [CI test lanes](fast-ci-gate.md) for the hosted selection policy. PAP-410 did not change the fast selection, concurrency, or timeouts. The manual-integration inventory no longer names the removed document workspace suite.

## PAP-444 measurements

### System Pi checkout

The figures below for `8aedef0` and `c35da4d` predate PAP-448. They are historical observations. The live coverage table uses the current inventory. A repeat on a quiet host is required for a speed comparison. The 3, 15 and 25 minute targets for Codex, Core and the complete parallel run remain unverified.

### Retired tests and retained safeguards

| Removed coverage | Retired owner | Historical serial cost on `8aedef0` |
| --- | --- | ---: |
| Pi `organizer-repair-run.test.ts` | Native Organizer repair and review budget | 2.366 s |
| Pi `builder-phase-intake.test.ts` · PAP-353 worker settlement case only | Scoped Organizer workers and their candidate handoff | Skipped in the cold run |
| Core `document-handoff-intake.test.ts` | Native requirements ticket intake | 3.157 s |
| Core `document-handoff-planning.test.ts` | Native planning, observation and recovery | 35.238 s |

These file times come from the earlier serial profile. They cannot predict a parallel speedup. The removed case was opt-in. All other intake cases remain.

Keep the original plan identity and ticket digest for branch observation and saved histories. Both review services still construct history for the Pi Planned/Actual tests. The publication and Git suites also check journal integrity, authorization and recovery. Separating those checks belongs to PAP-411. The Pi local-review contract tests still check request parsing and completion behavior.

### Earlier checkout

The December 16 base was `8aedef0` on a 16-CPU machine with Node 22.23.2 and pnpm 10.28.0. The first cold workspace build started without the four package dist directories. The warm build reused those outputs. The complete command rebuilds Core. Its total excludes the preceding workspace build. First TAP is measured from command start. TAP spans below run from the version header to the duration summary. All figures are seconds.

| Run | Build | First TAP | Drivers | Boundary | Core | Claude | Codex | Pi scripts | Pi source | Other | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold1 | 30.36 | 17.38 | 16.92 | 0.49 | 852.44 | 13.73 | 4.50 | 2.33 | 2013.90 | 23.07 | 2927.38 |
| warm1 | 30.78 | 17.07 | 16.78 | 0.51 | 853.65 | 13.51 | 4.38 | 2.31 | 2015.23 | 22.68 | 2929.04 |

Other time covers the internal build, process launch, validation, bundling and transitions. The timer cannot separate fixture work inside cases, host contention or Nix costs. Tools were already on PATH. A repeat cold run had a cancellation assertion failure in `local-source-security.test.ts`. All 24 cases passed in isolation. Competing host activity affected the repeat runs, so no cold or warm spread is claimed.

| Change | Command | Jobs | Source files completed | Wall | Goal |
| --- | --- | ---: | ---: | ---: | ---: |
| Base, all packages | `test` | 1 | 306 | 48m 47s cold, 48m 49s warm | Reference |
| Codex source and renewed inventory hash, `c35da4d` | `test:routine --since c35da4d` | 8 | 5 | 1m 56s | 3m |
| Core | `test:routine` | 8 | Pending | Pending | 15m |
| Packaging or lockfile fallback | `test:routine` | 8 | Pending | Pending | Complete coverage |
| All packages | `test:run:parallel` | 8 | Pending | Pending | 25m |

The Codex observation included the workspace build, drivers, boundary and Pi scripts. The three Codex files and both manifest readers completed. Another 291 files were outside the selection and ten were deferred for retiring features. This observation under load is a functional check. It cannot establish a controlled speedup. An earlier four-worker diagnostic hit four file timeouts under heavy host load and was interrupted. The bundle digest matched after cleanup.

### Source profile on `8aedef0`

The serial reporter recorded all four packages on December 16. The Pi template CLI file failed, so the run provides timing evidence only. File wall time includes the Node test child. The remainder after subtracting top-level cases includes startup, imports and hooks. Fixture setup inside cases remains part of those cases. The runner uses these file times as scheduling hints. New files run after known files at equal priority.

| Package | Files | File seconds | Case seconds | Unattributed seconds |
| --- | ---: | ---: | ---: | ---: |
| pa-core | 177 | 855.92 | 713.30 | 142.63 |
| claudecode-pa | 4 | 14.14 | 10.51 | 3.62 |
| codex-pa | 3 | 4.54 | 2.07 | 2.47 |
| pi-pa | 122 | 2017.75 | 1792.53 | 225.21 |

The table pairs independent rankings. Case numbers are reporter ordinals within each file, including nested events in the numbering.

| Slowest files | ms | Slowest top-level cases | ms | Outcome |
| --- | ---: | --- | ---: | --- |
| `packages/pi-pa/src/__tests__/pi-deploy.test.ts` | 319560 | `packages/pi-pa/src/__tests__/pi-template-cli.test.ts` #1 | 97057 | failed |
| `packages/pi-pa/src/__tests__/readonly-helper-contract.test.ts` | 222004 | `packages/pi-pa/src/__tests__/readonly-helper-contract.test.ts` #150 | 91997 | passed |
| `packages/pi-pa/src/__tests__/ordinary-local-development.test.ts` | 178446 | `packages/pi-pa/src/__tests__/ticket-admin-native.test.ts` #11 | 65627 | passed |
| `packages/pi-pa/src/__tests__/prepared-native.test.ts` | 177948 | `packages/pi-pa/src/__tests__/pi-deploy.test.ts` #81 | 64784 | passed |
| `packages/pi-pa/src/__tests__/ticket-admin-native.test.ts` | 130113 | `packages/pi-pa/src/__tests__/ordinary-local-development.test.ts` #12 | 45839 | passed |
| `packages/pi-pa/src/__tests__/pi-workflow-runtime.test.ts` | 117712 | `packages/pi-pa/src/__tests__/prepared-native.test.ts` #18 | 44932 | passed |
| `packages/pa-core/src/__tests__/document-handoff-review.test.ts` | 103294 | `packages/pi-pa/src/__tests__/pi-workflow-runtime.test.ts` #34 | 43361 | passed |
| `packages/pi-pa/src/__tests__/pi-template-cli.test.ts` | 97854 | `packages/pi-pa/src/__tests__/pi-workflow-runtime.test.ts` #35 | 41864 | passed |
| `packages/pi-pa/src/__tests__/builder-phase-intake.test.ts` | 88335 | `packages/pi-pa/src/__tests__/prepared-native.test.ts` #24 | 39913 | passed |
| `packages/pi-pa/src/__tests__/pi-treehouse.test.ts` | 75455 | `packages/pi-pa/src/__tests__/readonly-helper-contract.test.ts` #163 | 31612 | passed |
| `packages/pa-core/src/__tests__/document-content-publication.test.ts` | 63556 | `packages/pi-pa/src/__tests__/readonly-helper-contract.test.ts` #98 | 31403 | passed |
| `packages/pa-core/src/artifacts/__tests__/session.test.ts` | 48065 | `packages/pi-pa/src/__tests__/ordinary-local-development.test.ts` #13 | 30787 | passed |
| `packages/pa-core/src/__tests__/workflow-owner-integration.test.ts` | 47893 | `packages/pi-pa/src/__tests__/pi-deploy.test.ts` #52 | 30694 | passed |
| `packages/pa-core/src/__tests__/repository-finalization.test.ts` | 43766 | `packages/pa-core/src/__tests__/agent-api.test.ts` #4 | 30510 | passed |
| `packages/pa-core/src/__tests__/document-handoff-git.test.ts` | 38919 | `packages/pi-pa/src/__tests__/prepared-native.test.ts` #26 | 29516 | passed |
| `packages/pi-pa/src/__tests__/pi-background-runner.test.ts` | 38150 | `packages/pi-pa/src/__tests__/ticket-admin-native.test.ts` #18 | 27865 | passed |
| `packages/pa-core/src/__tests__/agent-api.test.ts` | 36106 | `packages/pi-pa/src/__tests__/ordinary-local-development.test.ts` #18 | 26314 | passed |
| `packages/pa-core/src/__tests__/document-handoff-planning.test.ts` | 35238 | `packages/pi-pa/src/__tests__/ticket-status-native.test.ts` #1 | 26186 | passed |
| `packages/pi-pa/src/__tests__/ticket-recovery.test.ts` | 28840 | `packages/pi-pa/src/__tests__/ordinary-local-development.test.ts` #19 | 26127 | passed |
| `packages/pi-pa/src/__tests__/ticket-status-native.test.ts` | 27393 | `packages/pi-pa/src/__tests__/pi-deploy.test.ts` #168 | 24051 | passed |

<details>
<summary>Every file and changes over 20% since PAP-410</summary>

PAP-410 timed separate invocations and covered only Core and Pi. “New” means absent from that measurement. Changes include differences in timing method and machine load.

Removed from the measured set — none.

| File | Wall ms | Top-level ms | Not attributed (process start, imports, hooks) ms | Change |
| --- | ---: | ---: | ---: | --- |
| `packages/claudecode-pa/src/__tests__/claude-deploy.test.ts` | 5823 | 4661 | 1161 | New |
| `packages/claudecode-pa/src/__tests__/run.test.ts` | 6560 | 5559 | 1001 | New |
| `packages/claudecode-pa/src/__tests__/tasks.test.ts` | 750 | 279 | 471 | New |
| `packages/claudecode-pa/src/__tests__/trust.test.ts` | 1003 | 12 | 990 | New |
| `packages/codex-pa/src/__tests__/events.test.ts` | 553 | 75 | 478 | New |
| `packages/codex-pa/src/__tests__/headless.test.ts` | 1403 | 402 | 1001 | New |
| `packages/codex-pa/src/__tests__/run.test.ts` | 2581 | 1592 | 989 | New |
| `packages/pa-core/src/__tests__/activity.test.ts` | 509 | 32 | 477 |  |
| `packages/pa-core/src/__tests__/advisory-operation-result.test.ts` | 583 | 104 | 479 |  |
| `packages/pa-core/src/__tests__/advisory-runtime-integrity.test.ts` | 12196 | 11442 | 754 |  |
| `packages/pa-core/src/__tests__/agent-api.test.ts` | 36106 | 34737 | 1370 |  |
| `packages/pa-core/src/__tests__/analyst-identity-composer.test.ts` | 736 | 8 | 728 |  |
| `packages/pa-core/src/__tests__/analyst-identity-origin.test.ts` | 1576 | 755 | 821 |  |
| `packages/pa-core/src/__tests__/analyst-identity.test.ts` | 1002 | 224 | 778 |  |
| `packages/pa-core/src/__tests__/auto-coordination.test.ts` | 1263 | 761 | 502 |  |
| `packages/pa-core/src/__tests__/auto-draft-ticket-append.test.ts` | 4760 | 4008 | 752 |  |
| `packages/pa-core/src/__tests__/auto-start.test.ts` | 992 | 420 | 572 |  |
| `packages/pa-core/src/__tests__/background-ownership.test.ts` | 1376 | 5 | 1371 | +31.7% |
| `packages/pa-core/src/__tests__/branch-cli.test.ts` | 2545 | 1164 | 1381 | +26.5% |
| `packages/pa-core/src/__tests__/builder-instruction-contract.test.ts` | 1430 | 31 | 1399 | +32.9% |
| `packages/pa-core/src/__tests__/builder-orchestrator-mode-evaluator-contract.test.ts` | 1360 | 3 | 1357 | +30.2% |
| `packages/pa-core/src/__tests__/builder-session-admission.test.ts` | 3617 | 2859 | 758 | +21.3% |
| `packages/pa-core/src/__tests__/builder-session-lease.test.ts` | 6774 | 5435 | 1339 | +30.6% |
| `packages/pa-core/src/__tests__/builder-writer.test.ts` | 4984 | 4154 | 830 | +28.6% |
| `packages/pa-core/src/__tests__/bulletins-trash.test.ts` | 1342 | 14 | 1328 | +24.7% |
| `packages/pa-core/src/__tests__/cli-agent-api-utils.test.ts` | 1390 | 24 | 1366 | +30.5% |
| `packages/pa-core/src/__tests__/cli-core-command.test.ts` | 8188 | 6755 | 1433 |  |
| `packages/pa-core/src/__tests__/codectx.test.ts` | 490 | 7 | 483 |  |
| `packages/pa-core/src/__tests__/codex-transcript.test.ts` | 471 | 9 | 462 | New |
| `packages/pa-core/src/__tests__/config-script-dependencies.test.ts` | 1048 | 586 | 462 |  |
| `packages/pa-core/src/__tests__/context-display.test.ts` | 2172 | 1401 | 771 | New |
| `packages/pa-core/src/__tests__/context-local-cli.test.ts` | 753 | 234 | 519 | New |
| `packages/pa-core/src/__tests__/daily-facts.test.ts` | 1489 | 291 | 1199 | New |
| `packages/pa-core/src/__tests__/dashboard-read.test.ts` | 1334 | 608 | 726 |  |
| `packages/pa-core/src/__tests__/delegate.test.ts` | 1755 | 961 | 794 | +84.0% |
| `packages/pa-core/src/__tests__/deploy-cli-repository.test.ts` | 3465 | 2079 | 1386 | +29.9% |
| `packages/pa-core/src/__tests__/deploy-events.test.ts` | 1434 | 100 | 1334 | +27.2% |
| `packages/pa-core/src/__tests__/deploy-status.test.ts` | 1680 | 326 | 1353 | +28.7% |
| `packages/pa-core/src/__tests__/document-content-publication.test.ts` | 63556 | 62726 | 829 |  |
| `packages/pa-core/src/__tests__/document-content-review.test.ts` | 10137 | 9390 | 748 |  |
| `packages/pa-core/src/__tests__/document-deployment-sources.test.ts` | 798 | 76 | 721 |  |
| `packages/pa-core/src/__tests__/document-handoff-branch.test.ts` | 1963 | 1216 | 747 |  |
| `packages/pa-core/src/__tests__/document-handoff-contract.test.ts` | 511 | 24 | 488 |  |
| `packages/pa-core/src/__tests__/document-handoff-git.test.ts` | 38919 | 38133 | 786 |  |
| `packages/pa-core/src/__tests__/document-handoff-intake.test.ts` | 3157 | 2335 | 822 |  |
| `packages/pa-core/src/__tests__/document-handoff-planning.test.ts` | 35238 | 34397 | 841 |  |
| `packages/pa-core/src/__tests__/document-handoff-review.test.ts` | 103294 | 102475 | 819 |  |
| `packages/pa-core/src/__tests__/document-package.test.ts` | 477 | 9 | 468 |  |
| `packages/pa-core/src/__tests__/document-reader-planned.test.ts` | 2277 | 1533 | 743 |  |
| `packages/pa-core/src/__tests__/document-reader-summary.test.ts` | 797 | 296 | 501 |  |
| `packages/pa-core/src/__tests__/document-reader-worker.test.ts` | 3988 | 3207 | 781 |  |
| `packages/pa-core/src/__tests__/document-reader.test.ts` | 5412 | 4672 | 739 |  |
| `packages/pa-core/src/__tests__/evaluator.test.ts` | 1443 | 58 | 1385 | +30.3% |
| `packages/pa-core/src/__tests__/evidence-workspace-config.test.ts` | 491 | 21 | 470 |  |
| `packages/pa-core/src/__tests__/execution-custody.test.ts` | 1680 | 904 | 776 |  |
| `packages/pa-core/src/__tests__/execution-plan.test.ts` | 3065 | 2302 | 763 |  |
| `packages/pa-core/src/__tests__/formatters.test.ts` | 813 | 7 | 806 |  |
| `packages/pa-core/src/__tests__/git-validation.test.ts` | 504 | 7 | 497 |  |
| `packages/pa-core/src/__tests__/health.test.ts` | 968 | 131 | 837 |  |
| `packages/pa-core/src/__tests__/immutable-document-policy.test.ts` | 1374 | 21 | 1353 | +31.7% |
| `packages/pa-core/src/__tests__/instruction-only-analyst.test.ts` | 977 | 255 | 722 |  |
| `packages/pa-core/src/__tests__/interactions-catalogue.test.ts` | 603 | 101 | 502 |  |
| `packages/pa-core/src/__tests__/interactions-contract.test.ts` | 482 | 18 | 464 |  |
| `packages/pa-core/src/__tests__/interactions-discovery.test.ts` | 847 | 364 | 483 |  |
| `packages/pa-core/src/__tests__/interactions-pap327.test.ts` | 508 | 29 | 480 |  |
| `packages/pa-core/src/__tests__/interactions-ticket.test.ts` | 6322 | 5566 | 756 |  |
| `packages/pa-core/src/__tests__/knowledge.test.ts` | 821 | 64 | 757 |  |
| `packages/pa-core/src/__tests__/launch-lifecycle.test.ts` | 2023 | 1261 | 762 |  |
| `packages/pa-core/src/__tests__/lean-immutable-primer.test.ts` | 2103 | 1366 | 737 |  |
| `packages/pa-core/src/__tests__/linked-branch-lifecycle.test.ts` | 5423 | 4073 | 1350 |  |
| `packages/pa-core/src/__tests__/local-git-effects.test.ts` | 1585 | 834 | 751 |  |
| `packages/pa-core/src/__tests__/local-source-diagnostic.test.ts` | 528 | 53 | 475 |  |
| `packages/pa-core/src/__tests__/local-source-failure.test.ts` | 500 | 28 | 471 |  |
| `packages/pa-core/src/__tests__/local-source-file.test.ts` | 603 | 106 | 498 |  |
| `packages/pa-core/src/__tests__/mode-capabilities.test.ts` | 908 | 166 | 741 |  |
| `packages/pa-core/src/__tests__/operator-terminal.test.ts` | 1240 | 780 | 460 |  |
| `packages/pa-core/src/__tests__/orchestration-report-template.test.ts` | 1357 | 2 | 1355 | +25.5% |
| `packages/pa-core/src/__tests__/ordinary-resume.test.ts` | 1634 | 242 | 1393 | +29.8% |
| `packages/pa-core/src/__tests__/ordinary-task-baseline.test.ts` | 24468 | 23633 | 835 |  |
| `packages/pa-core/src/__tests__/organizer-plan.test.ts` | 486 | 14 | 472 |  |
| `packages/pa-core/src/__tests__/pap-156-status-characterization.test.ts` | 2870 | 556 | 2314 |  |
| `packages/pa-core/src/__tests__/pap-157-status-tasks.test.ts` | 1525 | 168 | 1357 | +20.9% |
| `packages/pa-core/src/__tests__/passive-recording.test.ts` | 455 | 9 | 446 | New |
| `packages/pa-core/src/__tests__/paths-documents.test.ts` | 466 | 7 | 460 |  |
| `packages/pa-core/src/__tests__/paths.test.ts` | 490 | 10 | 480 |  |
| `packages/pa-core/src/__tests__/phase-report.test.ts` | 696 | 183 | 513 |  |
| `packages/pa-core/src/__tests__/pi-runtime-contracts.test.ts` | 1378 | 32 | 1347 | +24.8% |
| `packages/pa-core/src/__tests__/planned-actual.test.ts` | 1068 | 241 | 827 |  |
| `packages/pa-core/src/__tests__/planning-budget.test.ts` | 934 | 43 | 891 |  |
| `packages/pa-core/src/__tests__/prepared-workflow.test.ts` | 1144 | 340 | 804 |  |
| `packages/pa-core/src/__tests__/primer-artifact-routing.test.ts` | 742 | 24 | 718 |  |
| `packages/pa-core/src/__tests__/primer-builder-session.test.ts` | 752 | 15 | 737 |  |
| `packages/pa-core/src/__tests__/primer-handoff.test.ts` | 742 | 30 | 712 |  |
| `packages/pa-core/src/__tests__/primer.test.ts` | 1472 | 64 | 1409 |  |
| `packages/pa-core/src/__tests__/project-command-catalogue-files.test.ts` | 555 | 68 | 488 |  |
| `packages/pa-core/src/__tests__/project-command-catalogue.test.ts` | 589 | 51 | 539 |  |
| `packages/pa-core/src/__tests__/project-sensitive-policy.test.ts` | 3729 | 2493 | 1236 |  |
| `packages/pa-core/src/__tests__/public-unit-exports.test.ts` | 1349 | 2 | 1347 |  |
| `packages/pa-core/src/__tests__/public-web-content-source.test.ts` | 967 | 488 | 480 |  |
| `packages/pa-core/src/__tests__/public-web-reader.test.ts` | 3240 | 2758 | 482 |  |
| `packages/pa-core/src/__tests__/public-web-transport.test.ts` | 1513 | 1036 | 478 |  |
| `packages/pa-core/src/__tests__/public-web-workers.test.ts` | 3372 | 2860 | 512 |  |
| `packages/pa-core/src/__tests__/readonly-document-profile.test.ts` | 1544 | 814 | 731 |  |
| `packages/pa-core/src/__tests__/readonly-helper-cli.test.ts` | 5842 | 4436 | 1406 | +23.0% |
| `packages/pa-core/src/__tests__/recovery-inspection.test.ts` | 831 | 85 | 747 |  |
| `packages/pa-core/src/__tests__/registry.test.ts` | 2134 | 751 | 1383 |  |
| `packages/pa-core/src/__tests__/repo-contract-authority.test.ts` | 7955 | 7177 | 777 |  |
| `packages/pa-core/src/__tests__/repo-health.test.ts` | 511 | 34 | 477 |  |
| `packages/pa-core/src/__tests__/repo-setup.test.ts` | 6776 | 5988 | 788 |  |
| `packages/pa-core/src/__tests__/repos.test.ts` | 1210 | 723 | 487 |  |
| `packages/pa-core/src/__tests__/repository-admission.test.ts` | 23221 | 21871 | 1349 |  |
| `packages/pa-core/src/__tests__/repository-finalization.test.ts` | 43766 | 42954 | 812 | +22.0% |
| `packages/pa-core/src/__tests__/repository-isolation.test.ts` | 1234 | 483 | 751 |  |
| `packages/pa-core/src/__tests__/repository-write-guard.test.ts` | 495 | 35 | 460 |  |
| `packages/pa-core/src/__tests__/review-bundle-template.test.ts` | 5858 | 4666 | 1191 |  |
| `packages/pa-core/src/__tests__/review-contract.test.ts` | 772 | 229 | 543 |  |
| `packages/pa-core/src/__tests__/rogue-one-config.test.ts` | 2715 | 1957 | 758 |  |
| `packages/pa-core/src/__tests__/rogue-one-paired-resources.test.ts` | 727 | 1 | 725 | +22.1% |
| `packages/pa-core/src/__tests__/rogue-one.test.ts` | 876 | 83 | 794 |  |
| `packages/pa-core/src/__tests__/runtime-preference.test.ts` | 1385 | 24 | 1361 | +31.3% |
| `packages/pa-core/src/__tests__/runtime-profile.test.ts` | 474 | 4 | 470 | New |
| `packages/pa-core/src/__tests__/runtime-retirement.test.ts` | 1613 | 274 | 1339 | +24.0% |
| `packages/pa-core/src/__tests__/safety-policy.test.ts` | 869 | 392 | 477 |  |
| `packages/pa-core/src/__tests__/security-policy.test.ts` | 520 | 55 | 465 |  |
| `packages/pa-core/src/__tests__/selected-config-compatibility.test.ts` | 1812 | 1287 | 525 |  |
| `packages/pa-core/src/__tests__/semantic-briefing.test.ts` | 722 | 5 | 717 |  |
| `packages/pa-core/src/__tests__/semantic-candidate-discovery.test.ts` | 773 | 50 | 723 |  |
| `packages/pa-core/src/__tests__/semantic-source-inventory.test.ts` | 734 | 2 | 731 | +21.0% |
| `packages/pa-core/src/__tests__/sensitive-patterns.test.ts` | 492 | 24 | 469 |  |
| `packages/pa-core/src/__tests__/session-candidates.test.ts` | 694 | 186 | 507 |  |
| `packages/pa-core/src/__tests__/session-interaction.test.ts` | 489 | 6 | 483 |  |
| `packages/pa-core/src/__tests__/session-kind.test.ts` | 500 | 13 | 486 | New |
| `packages/pa-core/src/__tests__/session-objectives.test.ts` | 568 | 77 | 491 |  |
| `packages/pa-core/src/__tests__/signal.test.ts` | 869 | 142 | 727 |  |
| `packages/pa-core/src/__tests__/skills-sync.test.ts` | 494 | 19 | 475 | New |
| `packages/pa-core/src/__tests__/skills.test.ts` | 795 | 53 | 742 |  |
| `packages/pa-core/src/__tests__/source-content-security.test.ts` | 524 | 46 | 478 |  |
| `packages/pa-core/src/__tests__/task-snapshot.test.ts` | 1806 | 453 | 1354 |  |
| `packages/pa-core/src/__tests__/teams.test.ts` | 1362 | 22 | 1340 | +30.8% |
| `packages/pa-core/src/__tests__/template-cli.test.ts` | 2352 | 1156 | 1196 |  |
| `packages/pa-core/src/__tests__/template-consumer-roundtrip.test.ts` | 8523 | 7708 | 815 | +27.0% |
| `packages/pa-core/src/__tests__/template-document-diagnostics.test.ts` | 2125 | 1609 | 516 |  |
| `packages/pa-core/src/__tests__/template-documents.test.ts` | 3342 | 2822 | 520 |  |
| `packages/pa-core/src/__tests__/template-provenance.test.ts` | 677 | 162 | 514 |  |
| `packages/pa-core/src/__tests__/template-registry.test.ts` | 688 | 198 | 489 |  |
| `packages/pa-core/src/__tests__/template-service.test.ts` | 2579 | 2052 | 527 |  |
| `packages/pa-core/src/__tests__/template-ticket-compatibility.test.ts` | 5590 | 4779 | 811 | +21.0% |
| `packages/pa-core/src/__tests__/ticket-admin-context.test.ts` | 5341 | 4311 | 1029 |  |
| `packages/pa-core/src/__tests__/ticket-admin-service.test.ts` | 6749 | 5996 | 753 |  |
| `packages/pa-core/src/__tests__/ticket-branch-observation.test.ts` | 2671 | 1323 | 1348 |  |
| `packages/pa-core/src/__tests__/ticket-comment-admission.test.ts` | 3714 | 2965 | 749 |  |
| `packages/pa-core/src/__tests__/ticket-create-intent.test.ts` | 4522 | 3795 | 727 |  |
| `packages/pa-core/src/__tests__/ticket-handoff-intent.test.ts` | 8020 | 7307 | 713 |  |
| `packages/pa-core/src/__tests__/ticket-ordinary-reference.test.ts` | 4526 | 3797 | 728 |  |
| `packages/pa-core/src/__tests__/ticket-ownership-diagnostics.test.ts` | 2488 | 1736 | 752 | +20.2% |
| `packages/pa-core/src/__tests__/ticket-planning-intent.test.ts` | 6570 | 5845 | 725 |  |
| `packages/pa-core/src/__tests__/ticket-report.test.ts` | 6075 | 4705 | 1370 |  |
| `packages/pa-core/src/__tests__/ticket-status.test.ts` | 13896 | 13160 | 736 |  |
| `packages/pa-core/src/__tests__/tickets-bulletins.test.ts` | 1583 | 205 | 1377 | +30.1% |
| `packages/pa-core/src/__tests__/tickets-parity.test.ts` | 3056 | 1666 | 1390 |  |
| `packages/pa-core/src/__tests__/time.test.ts` | 453 | 3 | 450 |  |
| `packages/pa-core/src/__tests__/tracked-model.test.ts` | 505 | 8 | 497 | New |
| `packages/pa-core/src/__tests__/tracked-run.test.ts` | 2019 | 1242 | 777 | New |
| `packages/pa-core/src/__tests__/tracked-tool-safety.test.ts` | 541 | 68 | 473 | New |
| `packages/pa-core/src/__tests__/tracked-worktree.test.ts` | 1764 | 1021 | 742 | New |
| `packages/pa-core/src/__tests__/treehouse-ticket-concurrency.test.ts` | 13285 | 12429 | 856 | +25.2% |
| `packages/pa-core/src/__tests__/treehouse.test.ts` | 502 | 18 | 484 |  |
| `packages/pa-core/src/__tests__/usage-daily.test.ts` | 2144 | 915 | 1229 | New |
| `packages/pa-core/src/__tests__/validation-executor.test.ts` | 4155 | 3619 | 536 |  |
| `packages/pa-core/src/__tests__/workflow-adoption.test.ts` | 3237 | 2504 | 733 |  |
| `packages/pa-core/src/__tests__/workflow-cli.test.ts` | 723 | 21 | 702 |  |
| `packages/pa-core/src/__tests__/workflow-consumer.test.ts` | 753 | 139 | 615 |  |
| `packages/pa-core/src/__tests__/workflow-contract.test.ts` | 739 | 198 | 541 |  |
| `packages/pa-core/src/__tests__/workflow-document-continuation.test.ts` | 12906 | 12030 | 875 |  |
| `packages/pa-core/src/__tests__/workflow-owner-integration.test.ts` | 47893 | 47062 | 831 |  |
| `packages/pa-core/src/__tests__/workflow-resources.test.ts` | 3732 | 2990 | 742 |  |
| `packages/pa-core/src/__tests__/workflow-startup.test.ts` | 1822 | 1085 | 737 |  |
| `packages/pa-core/src/__tests__/workflow-state.test.ts` | 14378 | 13608 | 771 |  |
| `packages/pa-core/src/artifacts/__tests__/feedback.test.ts` | 858 | 346 | 513 |  |
| `packages/pa-core/src/artifacts/__tests__/manifest.test.ts` | 649 | 153 | 496 |  |
| `packages/pa-core/src/artifacts/__tests__/policy.test.ts` | 536 | 20 | 516 |  |
| `packages/pa-core/src/artifacts/__tests__/private-release-json.test.ts` | 558 | 62 | 496 |  |
| `packages/pa-core/src/artifacts/__tests__/render.test.ts` | 1512 | 312 | 1199 | +26.1% |
| `packages/pa-core/src/artifacts/__tests__/session.test.ts` | 48065 | 46817 | 1248 |  |
| `packages/pi-pa/src/__tests__/advisory-runtime.test.ts` | 1654 | 487 | 1166 |  |
| `packages/pi-pa/src/__tests__/analyst-identity-adapter.test.ts` | 2772 | 73 | 2700 |  |
| `packages/pi-pa/src/__tests__/analyst-identity-launch.test.ts` | 5872 | 3140 | 2732 |  |
| `packages/pi-pa/src/__tests__/analyst-identity-session.test.ts` | 3519 | 664 | 2855 |  |
| `packages/pi-pa/src/__tests__/analyst-identity-ticket.test.ts` | 2359 | 1370 | 989 |  |
| `packages/pi-pa/src/__tests__/analyst-workflow.test.ts` | 18629 | 15233 | 3396 |  |
| `packages/pi-pa/src/__tests__/axi-browser-routing.test.ts` | 504 | 39 | 465 |  |
| `packages/pi-pa/src/__tests__/axi-mcp-observation.test.ts` | 642 | 103 | 539 |  |
| `packages/pi-pa/src/__tests__/axi-policy.test.ts` | 7893 | 6805 | 1088 |  |
| `packages/pi-pa/src/__tests__/builder-manager-ordinary.test.ts` | 3011 | 234 | 2778 |  |
| `packages/pi-pa/src/__tests__/builder-manager-owner.test.ts` | 1264 | 264 | 1000 |  |
| `packages/pi-pa/src/__tests__/builder-manager-roster.test.ts` | 2804 | 22 | 2781 |  |
| `packages/pi-pa/src/__tests__/builder-manager-startup.test.ts` | 1062 | 29 | 1033 |  |
| `packages/pi-pa/src/__tests__/builder-phase-commit.test.ts` | 7544 | 4740 | 2805 | +33.9% |
| `packages/pi-pa/src/__tests__/builder-phase-intake.test.ts` | 88335 | 85289 | 3047 | +45.7% |
| `packages/pi-pa/src/__tests__/child-reconciliation.test.ts` | 22540 | 19485 | 3056 | +33.2% |
| `packages/pi-pa/src/__tests__/deployment-startup-diagnostics.test.ts` | 12911 | 11881 | 1030 | +25.0% |
| `packages/pi-pa/src/__tests__/document-session.test.ts` | 956 | 1 | 954 |  |
| `packages/pi-pa/src/__tests__/evidence-workspace-cli.test.ts` | 14738 | 14263 | 474 | +21.0% |
| `packages/pi-pa/src/__tests__/evidence-workspace-native.test.ts` | 8391 | 5428 | 2963 | +27.1% |
| `packages/pi-pa/src/__tests__/evidence-workspace.test.ts` | 5070 | 4067 | 1003 |  |
| `packages/pi-pa/src/__tests__/execution-diagnostics.test.ts` | 3378 | 313 | 3066 |  |
| `packages/pi-pa/src/__tests__/foreground-terminal-publication.test.ts` | 973 | 5 | 968 |  |
| `packages/pi-pa/src/__tests__/git-state-recorder.test.ts` | 2865 | 2406 | 459 |  |
| `packages/pi-pa/src/__tests__/guarded-readback.test.ts` | 3064 | 162 | 2902 |  |
| `packages/pi-pa/src/__tests__/herdr-exit-cleanup.test.ts` | 16058 | 15002 | 1056 |  |
| `packages/pi-pa/src/__tests__/herdr-lifecycle.test.ts` | 499 | 51 | 448 |  |
| `packages/pi-pa/src/__tests__/herdr-peer-exchange.test.ts` | 502 | 23 | 480 |  |
| `packages/pi-pa/src/__tests__/herdr-protocol-conformance.test.ts` | 462 | 9 | 453 |  |
| `packages/pi-pa/src/__tests__/implement-effect-executor.test.ts` | 472 | 31 | 441 |  |
| `packages/pi-pa/src/__tests__/implement-effect-pilot.test.ts` | 1032 | 3 | 1029 |  |
| `packages/pi-pa/src/__tests__/interactions-discovery-native.test.ts` | 1272 | 31 | 1242 |  |
| `packages/pi-pa/src/__tests__/interactions-ticket-native.test.ts` | 6884 | 3816 | 3068 | +25.8% |
| `packages/pi-pa/src/__tests__/launch-boundary.test.ts` | 1062 | 14 | 1048 |  |
| `packages/pi-pa/src/__tests__/local-image-type.test.ts` | 2047 | 34 | 2013 |  |
| `packages/pi-pa/src/__tests__/local-read-paths.test.ts` | 994 | 5 | 989 |  |
| `packages/pi-pa/src/__tests__/local-review-contract.test.ts` | 1605 | 622 | 982 |  |
| `packages/pi-pa/src/__tests__/local-source-security.test.ts` | 8869 | 5961 | 2909 |  |
| `packages/pi-pa/src/__tests__/matrix-compatibility.test.ts` | 1086 | 42 | 1044 |  |
| `packages/pi-pa/src/__tests__/mode-capability-session.test.ts` | 10210 | 7193 | 3017 | +33.9% |
| `packages/pi-pa/src/__tests__/native-execution-administration.test.ts` | 1037 | 31 | 1006 |  |
| `packages/pi-pa/src/__tests__/native-execution-evidence.test.ts` | 1734 | 740 | 994 |  |
| `packages/pi-pa/src/__tests__/native-execution-session-log.test.ts` | 1037 | 14 | 1022 |  |
| `packages/pi-pa/src/__tests__/nixos-prerequisites.test.ts` | 1595 | 578 | 1017 |  |
| `packages/pi-pa/src/__tests__/ordinary-local-development.test.ts` | 178446 | 175707 | 2739 | +52.3% |
| `packages/pi-pa/src/__tests__/organizer-repair-run.test.ts` | 2366 | 1284 | 1082 |  |
| `packages/pi-pa/src/__tests__/pap-156-characterization.test.ts` | 3313 | 264 | 3050 |  |
| `packages/pi-pa/src/__tests__/pap-167-retry-smoke.test.ts` | 488 | 16 | 472 |  |
| `packages/pi-pa/src/__tests__/pi-adapter.test.ts` | 4290 | 3172 | 1118 |  |
| `packages/pi-pa/src/__tests__/pi-agent-context.test.ts` | 3143 | 84 | 3060 |  |
| `packages/pi-pa/src/__tests__/pi-background-runner.test.ts` | 38150 | 35395 | 2755 |  |
| `packages/pi-pa/src/__tests__/pi-bare-builder.test.ts` | 4659 | 1530 | 3128 | +24.5% |
| `packages/pi-pa/src/__tests__/pi-cli-startup.test.ts` | 4109 | 1361 | 2748 |  |
| `packages/pi-pa/src/__tests__/pi-context-reader-ui.test.ts` | 1687 | 953 | 734 |  |
| `packages/pi-pa/src/__tests__/pi-context-ticket.test.ts` | 4150 | 3123 | 1027 |  |
| `packages/pi-pa/src/__tests__/pi-context-ui.test.ts` | 1273 | 126 | 1147 |  |
| `packages/pi-pa/src/__tests__/pi-deploy.test.ts` | 319560 | 316671 | 2888 | +64.5% |
| `packages/pi-pa/src/__tests__/pi-dirty-borrow-approval.test.ts` | 1207 | 12 | 1194 |  |
| `packages/pi-pa/src/__tests__/pi-execution-custody.test.ts` | 3254 | 238 | 3016 |  |
| `packages/pi-pa/src/__tests__/pi-extension-composition.test.ts` | 3982 | 763 | 3220 |  |
| `packages/pi-pa/src/__tests__/pi-git-context.test.ts` | 3698 | 1527 | 2171 |  |
| `packages/pi-pa/src/__tests__/pi-native-host.test.ts` | 3915 | 856 | 3059 |  |
| `packages/pi-pa/src/__tests__/pi-phase-report.test.ts` | 3179 | 74 | 3106 |  |
| `packages/pi-pa/src/__tests__/pi-phase3.test.ts` | 3687 | 548 | 3138 |  |
| `packages/pi-pa/src/__tests__/pi-planned-actual.test.ts` | 18171 | 15124 | 3047 |  |
| `packages/pi-pa/src/__tests__/pi-prepared-workflow.test.ts` | 16480 | 13314 | 3167 | +44.1% |
| `packages/pi-pa/src/__tests__/pi-primer-transport.test.ts` | 4136 | 1375 | 2761 |  |
| `packages/pi-pa/src/__tests__/pi-question.test.ts` | 2415 | 11 | 2404 |  |
| `packages/pi-pa/src/__tests__/pi-template-cli.test.ts` | 97854 | 97057 | 797 |  |
| `packages/pi-pa/src/__tests__/pi-template-tool.test.ts` | 23373 | 19752 | 3621 |  |
| `packages/pi-pa/src/__tests__/pi-todo.test.ts` | 3212 | 342 | 2871 |  |
| `packages/pi-pa/src/__tests__/pi-treehouse.test.ts` | 75455 | 72677 | 2778 | +42.7% |
| `packages/pi-pa/src/__tests__/pi-validation-executor.test.ts` | 4307 | 3312 | 995 |  |
| `packages/pi-pa/src/__tests__/pi-workflow-decision.test.ts` | 2675 | 24 | 2651 |  |
| `packages/pi-pa/src/__tests__/pi-workflow-runtime.test.ts` | 117712 | 114932 | 2781 | +40.7% |
| `packages/pi-pa/src/__tests__/prepared-native.test.ts` | 177948 | 175057 | 2891 | +46.8% |
| `packages/pi-pa/src/__tests__/private-release-tool.test.ts` | 4071 | 1156 | 2916 |  |
| `packages/pi-pa/src/__tests__/process-identity.test.ts` | 4545 | 3522 | 1023 |  |
| `packages/pi-pa/src/__tests__/project-command-catalogue-execution.test.ts` | 5208 | 4256 | 951 |  |
| `packages/pi-pa/src/__tests__/project-command-contract.test.ts` | 1322 | 357 | 964 |  |
| `packages/pi-pa/src/__tests__/project-command-source.test.ts` | 2821 | 64 | 2757 |  |
| `packages/pi-pa/src/__tests__/project-dashboard-branch-details.test.ts` | 6128 | 5140 | 987 |  |
| `packages/pi-pa/src/__tests__/project-dashboard-diff-hunks.test.ts` | 994 | 5 | 989 |  |
| `packages/pi-pa/src/__tests__/project-dashboard-server.test.ts` | 1241 | 218 | 1023 |  |
| `packages/pi-pa/src/__tests__/project-dashboard-sessions.test.ts` | 1115 | 112 | 1003 |  |
| `packages/pi-pa/src/__tests__/project-dashboard-worktrees.test.ts` | 1010 | 33 | 977 |  |
| `packages/pi-pa/src/__tests__/project-test-env-input.test.ts` | 507 | 58 | 449 |  |
| `packages/pi-pa/src/__tests__/project-test-invocation.test.ts` | 458 | 5 | 453 |  |
| `packages/pi-pa/src/__tests__/public-web-launch.test.ts` | 3159 | 87 | 3072 |  |
| `packages/pi-pa/src/__tests__/read-publication.test.ts` | 6489 | 3505 | 2984 |  |
| `packages/pi-pa/src/__tests__/readonly-document-profile.test.ts` | 3379 | 682 | 2697 |  |
| `packages/pi-pa/src/__tests__/readonly-helper-contract.test.ts` | 222004 | 219252 | 2753 |  |
| `packages/pi-pa/src/__tests__/repo-setup-native.test.ts` | 12159 | 9490 | 2669 |  |
| `packages/pi-pa/src/__tests__/repository-isolation-adapter.test.ts` | 1320 | 268 | 1052 |  |
| `packages/pi-pa/src/__tests__/repository-isolation-launch.test.ts` | 3399 | 694 | 2705 |  |
| `packages/pi-pa/src/__tests__/requirements-tool-parity.test.ts` | 5027 | 2099 | 2928 | +22.3% |
| `packages/pi-pa/src/__tests__/review-preflight.test.ts` | 2840 | 211 | 2629 |  |
| `packages/pi-pa/src/__tests__/review-worktree-contract.test.ts` | 20192 | 17496 | 2696 | +28.5% |
| `packages/pi-pa/src/__tests__/run.test.ts` | 4115 | 1346 | 2768 | New |
| `packages/pi-pa/src/__tests__/runtime-normalization.test.ts` | 1002 | 2 | 1000 |  |
| `packages/pi-pa/src/__tests__/runtime-start-gate.test.ts` | 1236 | 260 | 976 |  |
| `packages/pi-pa/src/__tests__/selected-pi-launch.test.ts` | 2108 | 182 | 1926 |  |
| `packages/pi-pa/src/__tests__/selected-resource-host.test.ts` | 17069 | 14136 | 2933 | +36.1% |
| `packages/pi-pa/src/__tests__/selected-resource-read.test.ts` | 3848 | 2662 | 1186 |  |
| `packages/pi-pa/src/__tests__/session-cli.test.ts` | 4040 | 2972 | 1068 |  |
| `packages/pi-pa/src/__tests__/session-dashboard-cli.test.ts` | 6978 | 5921 | 1057 |  |
| `packages/pi-pa/src/__tests__/session-dashboard-server.test.ts` | 1649 | 605 | 1045 |  |
| `packages/pi-pa/src/__tests__/session-herdr-budget.test.ts` | 459 | 14 | 445 |  |
| `packages/pi-pa/src/__tests__/session-herdr.test.ts` | 1044 | 70 | 975 |  |
| `packages/pi-pa/src/__tests__/session-inventory.test.ts` | 993 | 25 | 968 |  |
| `packages/pi-pa/src/__tests__/session-view.test.ts` | 1054 | 47 | 1006 |  |
| `packages/pi-pa/src/__tests__/source-composition-boundary.test.ts` | 3169 | 60 | 3109 |  |
| `packages/pi-pa/src/__tests__/terminal-reconciliation.test.ts` | 10402 | 7446 | 2956 | +23.4% |
| `packages/pi-pa/src/__tests__/ticket-admin-native.test.ts` | 130113 | 127014 | 3098 |  |
| `packages/pi-pa/src/__tests__/ticket-recovery.test.ts` | 28840 | 27869 | 972 | +21.0% |
| `packages/pi-pa/src/__tests__/ticket-status-native.test.ts` | 27393 | 26186 | 1207 |  |
| `packages/pi-pa/src/__tests__/ticket-worktree-exit.test.ts` | 13544 | 12489 | 1055 |  |
| `packages/pi-pa/src/__tests__/ticket-worktree-return.test.ts` | 12300 | 11323 | 977 |  |
| `packages/pi-pa/src/__tests__/treehouse-runtime.test.ts` | 1017 | 37 | 980 |  |
| `packages/pi-pa/src/__tests__/workflow-config.test.ts` | 18556 | 15628 | 2928 | +29.5% |
| `packages/pi-pa/src/__tests__/workflow-startup.test.ts` | 2946 | 142 | 2804 |  |
| `packages/pi-pa/src/__tests__/workspace-disclosure.test.ts` | 981 | 7 | 974 |  |

</details>


### Coverage by command

Run `node scripts/dev/test-coverage-map.mjs` to regenerate the rows. Each stage denotes its role in the chain. The current complete and code lanes build Core, while routine and develop-fast build the workspace. The latter build includes Pi validation and ordinary bundling. The portable replacement is `pi-workflow-code-cases.ts`. The following files run one at a time after the pool. Each passed alone on the same commit after an unsuccessful eight-worker run. No case assertion or deadline was relaxed.

| File | Observation on `8e2d8ec` unless noted |
| --- | --- |
| `packages/pa-core/src/__tests__/document-reader-worker.test.ts` | case 2 failed with eight workers |
| `packages/pi-pa/src/__tests__/pi-background-runner.test.ts` | case 20 failed with eight workers on `c529319`. All 41 cases passed in isolation before and after that run. |
| `packages/pi-pa/src/__tests__/pi-deploy.test.ts` | reached the 600 s file limit with eight workers |
| `packages/pi-pa/src/__tests__/pi-native-host.test.ts` | case 14 failed with eight workers |
| `packages/pi-pa/src/__tests__/builder-phase-intake.test.ts` | cases 21, 7 and 8 failed with eight workers on `68cd156` |
| `packages/pi-pa/src/__tests__/herdr-exit-cleanup.test.ts` | case 51 failed with eight workers on `68cd156` |
| `packages/pi-pa/src/__tests__/local-source-security.test.ts` | case 8 failed with eight workers on `68cd156` |
| `packages/pi-pa/src/__tests__/pi-context-ticket.test.ts` | case 8 failed with eight workers on `68cd156` |
| `packages/pi-pa/src/__tests__/pi-template-cli.test.ts` | case 1 failed with eight workers on `3f45701` |

<details>
<summary>Source files and prerequisite stages</summary>

Inventory of 316 entries. Tags overlap.

- stage 8, pa-core 177, serial 9, PAP-426 6, manual 9, claudecode-pa 4, codex-pa 6, pi-pa 121, PAP-415 2
- test:routine — always 6, when affected 302, only when the feature changes 8
- test:develop-fast — always 19, never 296, portable replacement 1
- test:code — always 303, never 12, portable replacement 1
- test — always 316

| Entry | Tags | test:routine | test:develop-fast | test:code | test |
| --- | --- | --- | --- | --- | --- |
| `build` | stage | always | always | always | always |
| `drivers` | stage | always | always | always | always |
| `boundary` | stage | always | never | always | always |
| `validation` | stage | always | never | always | always |
| `ordinary` | stage | always | never | always | always |
| `pi-scripts` | stage | always | always | always | always |
| `plugins` | stage | when affected | never | always | always |
| `restore` | stage | when affected | never | always | always |
| `packages/pa-core/src/__tests__/activity.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/advisory-operation-result.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/advisory-runtime-integrity.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/agent-api.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/analyst-identity-composer.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/analyst-identity-origin.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/analyst-identity.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/auto-coordination.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/auto-draft-ticket-append.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/auto-start.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/background-ownership.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/branch-cli.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/builder-instruction-contract.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/builder-orchestrator-mode-evaluator-contract.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/builder-session-admission.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/builder-session-lease.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/builder-writer.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/bulletins-trash.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/cli-agent-api-utils.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/cli-core-command.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/codectx.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/codex-transcript.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/config-script-dependencies.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/context-display.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/context-local-cli.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/daily-facts.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/dashboard-facts.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/dashboard-read.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/delegate.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/deploy-cli-repository.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/deploy-events.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/deploy-status.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-content-publication.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-content-review.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-deployment-sources.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-handoff-branch.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-handoff-contract.test.ts` | pa-core | when affected | always | always | always |
| `packages/pa-core/src/__tests__/document-handoff-git.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-handoff-review.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-package.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-reader-planned.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-reader-summary.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-reader-worker.test.ts` | pa-core, serial | when affected | never | always | always |
| `packages/pa-core/src/__tests__/document-reader.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/evaluator.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/evidence-workspace-config.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/execution-custody.test.ts` | pa-core, PAP-426 | only when the feature changes | never | always | always |
| `packages/pa-core/src/__tests__/execution-plan.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/formatters.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/git-validation.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/health.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/immutable-document-policy.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/instruction-only-analyst.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/interactions-catalogue.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/interactions-contract.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/interactions-discovery.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/interactions-pap327.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/interactions-ticket.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/knowledge.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/launch-lifecycle.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/lean-immutable-primer.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/linked-branch-lifecycle.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/local-git-effects.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/local-source-diagnostic.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/local-source-failure.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/local-source-file.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/mode-capabilities.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/operator-terminal.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/orchestration-report-template.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ordinary-resume.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ordinary-task-baseline.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/organizer-plan.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/pap-156-status-characterization.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/pap-157-status-tasks.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/passive-recording.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/paths-documents.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/paths.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/phase-report.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/pi-runtime-contracts.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/planned-actual.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/planning-budget.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/prepared-workflow.test.ts` | pa-core, PAP-426 | only when the feature changes | never | always | always |
| `packages/pa-core/src/__tests__/primer-artifact-routing.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/primer-builder-session.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/primer-handoff.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/primer.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/project-command-catalogue-files.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/project-command-catalogue.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/project-sensitive-policy.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/public-unit-exports.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/public-web-content-source.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/public-web-reader.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/public-web-transport.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/public-web-workers.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/readonly-document-profile.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/readonly-helper-cli.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/recovery-inspection.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/registry.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/repo-contract-authority.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/repo-health.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/repo-setup.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/repos.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/repository-admission.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/repository-finalization.test.ts` | pa-core, PAP-426 | only when the feature changes | never | always | always |
| `packages/pa-core/src/__tests__/repository-isolation.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/repository-write-guard.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/review-bundle-template.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/review-contract.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/rogue-one-config.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/rogue-one-paired-resources.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/rogue-one.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/runtime-preference.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/runtime-profile.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/runtime-retirement.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/safety-policy.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/security-policy.test.ts` | pa-core | when affected | always | always | always |
| `packages/pa-core/src/__tests__/selected-config-compatibility.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/semantic-briefing.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/semantic-candidate-discovery.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/semantic-source-inventory.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/sensitive-patterns.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/session-candidates.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/session-interaction.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/session-kind.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/session-objectives.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/signal.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/skills-sync.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/skills.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/source-content-security.test.ts` | pa-core | when affected | always | always | always |
| `packages/pa-core/src/__tests__/task-snapshot.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/teams.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/template-cli.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/template-consumer-roundtrip.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/template-document-diagnostics.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/template-documents.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/template-provenance.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/template-registry.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/template-service.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/template-ticket-compatibility.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ticket-admin-context.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ticket-admin-service.test.ts` | pa-core | when affected | always | always | always |
| `packages/pa-core/src/__tests__/ticket-branch-observation.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ticket-comment-admission.test.ts` | pa-core | when affected | always | always | always |
| `packages/pa-core/src/__tests__/ticket-create-intent.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ticket-handoff-intent.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ticket-ordinary-reference.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ticket-ownership-diagnostics.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ticket-planning-intent.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ticket-report.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/ticket-status.test.ts` | pa-core | when affected | always | always | always |
| `packages/pa-core/src/__tests__/tickets-bulletins.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/tickets-parity.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/time.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/tracked-effort.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/tracked-model.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/tracked-run.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/tracked-tool-safety.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/tracked-worktree.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/treehouse-ticket-concurrency.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/treehouse.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/usage-daily.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/validation-executor.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/workflow-adoption.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/workflow-cli.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/workflow-consumer.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/workflow-contract.test.ts` | pa-core | when affected | always | always | always |
| `packages/pa-core/src/__tests__/workflow-document-continuation.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/workflow-owner-integration.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/workflow-resources.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/workflow-startup.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/__tests__/workflow-state.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/artifacts/__tests__/feedback.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/artifacts/__tests__/manifest.test.ts` | pa-core, manual | when affected | never | never | always |
| `packages/pa-core/src/artifacts/__tests__/policy.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/artifacts/__tests__/private-release-json.test.ts` | pa-core | when affected | never | always | always |
| `packages/pa-core/src/artifacts/__tests__/render.test.ts` | pa-core, manual | when affected | never | never | always |
| `packages/pa-core/src/artifacts/__tests__/session.test.ts` | pa-core, manual | when affected | never | never | always |
| `packages/claudecode-pa/src/__tests__/claude-deploy.test.ts` | claudecode-pa | when affected | never | never | always |
| `packages/claudecode-pa/src/__tests__/run.test.ts` | claudecode-pa | when affected | never | never | always |
| `packages/claudecode-pa/src/__tests__/tasks.test.ts` | claudecode-pa | when affected | never | never | always |
| `packages/claudecode-pa/src/__tests__/trust.test.ts` | claudecode-pa | when affected | never | never | always |
| `packages/codex-pa/src/__tests__/effort.test.ts` | codex-pa | when affected | always | always | always |
| `packages/codex-pa/src/__tests__/events.test.ts` | codex-pa | when affected | always | always | always |
| `packages/codex-pa/src/__tests__/headless.test.ts` | codex-pa | when affected | always | always | always |
| `packages/codex-pa/src/__tests__/run.test.ts` | codex-pa | when affected | always | always | always |
| `packages/codex-pa/src/__tests__/session-tools.test.ts` | codex-pa | when affected | always | always | always |
| `packages/codex-pa/src/__tests__/statusline.test.ts` | codex-pa | when affected | always | always | always |
| `packages/pi-pa/src/__tests__/advisory-runtime.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/analyst-identity-adapter.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/analyst-identity-launch.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/analyst-identity-session.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/analyst-identity-ticket.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/analyst-workflow.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/axi-browser-routing.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/axi-mcp-observation.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/axi-policy.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/builder-manager-ordinary.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/builder-manager-owner.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/builder-manager-roster.test.ts` | pi-pa, PAP-415 | only when the feature changes | never | always | always |
| `packages/pi-pa/src/__tests__/builder-manager-startup.test.ts` | pi-pa, PAP-415 | only when the feature changes | never | always | always |
| `packages/pi-pa/src/__tests__/builder-phase-commit.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/builder-phase-intake.test.ts` | pi-pa, serial | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/child-reconciliation.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/deployment-startup-diagnostics.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/document-session.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/evidence-workspace-cli.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/evidence-workspace-native.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/evidence-workspace.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/execution-diagnostics.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/foreground-terminal-publication.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/git-state-recorder.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/guarded-readback.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/herdr-exit-cleanup.test.ts` | pi-pa, serial | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/herdr-lifecycle.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/herdr-peer-exchange.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/herdr-protocol-conformance.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/implement-effect-executor.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/implement-effect-pilot.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/interactions-discovery-native.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/interactions-ticket-native.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/launch-boundary.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/local-image-type.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/local-read-paths.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/local-review-contract.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/local-source-security.test.ts` | pi-pa, serial | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/matrix-compatibility.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/mode-capability-session.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/native-execution-administration.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/native-execution-evidence.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/native-execution-session-log.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/nixos-prerequisites.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/ordinary-local-development.test.ts` | pi-pa, manual | when affected | never | never | always |
| `packages/pi-pa/src/__tests__/pap-156-characterization.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pap-167-retry-smoke.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-adapter.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-agent-context.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-background-runner.test.ts` | pi-pa, serial | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-bare-builder.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-cli-startup.test.ts` | pi-pa | when affected | always | always | always |
| `packages/pi-pa/src/__tests__/pi-context-reader-ui.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-context-ticket.test.ts` | pi-pa, serial | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-context-ui.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-deploy.test.ts` | pi-pa, manual, PAP-426, serial | only when the feature changes | never | never | always |
| `packages/pi-pa/src/__tests__/pi-dirty-borrow-approval.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-execution-custody.test.ts` | pi-pa, PAP-426 | only when the feature changes | always | always | always |
| `packages/pi-pa/src/__tests__/pi-extension-composition.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-git-context.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-native-host.test.ts` | pi-pa, serial | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-phase-report.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-phase3.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-planned-actual.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-prepared-workflow.test.ts` | pi-pa, PAP-426 | only when the feature changes | never | always | always |
| `packages/pi-pa/src/__tests__/pi-primer-transport.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-question.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-template-cli.test.ts` | pi-pa, serial | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-template-tool.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-todo.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-treehouse.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-validation-executor.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-workflow-decision.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/pi-workflow-runtime.test.ts` | pi-pa, manual | when affected | portable replacement | portable replacement | always |
| `packages/pi-pa/src/__tests__/prepared-native.test.ts` | pi-pa, manual | when affected | never | never | always |
| `packages/pi-pa/src/__tests__/private-release-tool.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/process-identity.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/project-command-catalogue-execution.test.ts` | pi-pa, manual | when affected | never | never | always |
| `packages/pi-pa/src/__tests__/project-command-contract.test.ts` | pi-pa, manual | when affected | never | never | always |
| `packages/pi-pa/src/__tests__/project-command-source.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/project-dashboard-branch-details.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/project-dashboard-diff-hunks.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/project-dashboard-server.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/project-dashboard-sessions.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/project-dashboard-worktrees.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/project-test-env-input.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/project-test-invocation.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/public-web-launch.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/read-publication.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/readonly-document-profile.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/readonly-helper-contract.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/repo-setup-native.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/repository-isolation-adapter.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/repository-isolation-launch.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/requirements-tool-parity.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/review-preflight.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/review-worktree-contract.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/run.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/runtime-normalization.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/runtime-start-gate.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/selected-pi-launch.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/selected-resource-host.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/selected-resource-read.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/session-cli.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/session-dashboard-cli.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/session-dashboard-server.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/session-herdr-budget.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/session-herdr.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/session-inventory.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/session-view.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/source-composition-boundary.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/terminal-reconciliation.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/ticket-admin-native.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/ticket-recovery.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/ticket-status-native.test.ts` | pi-pa | when affected | always | always | always |
| `packages/pi-pa/src/__tests__/ticket-worktree-exit.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/ticket-worktree-return.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/treehouse-runtime.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/workflow-config.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/workflow-startup.test.ts` | pi-pa | when affected | never | always | always |
| `packages/pi-pa/src/__tests__/workspace-disclosure.test.ts` | pi-pa | when affected | never | always | always |

</details>

## Measured result · 2026-12-10

Test-input commit: `6bf8c719990fd7d98da9a6b356948f3f269cde25`. Node 22.23.5; pnpm 10.28.0. Serial, prebuilt source runs with Pi editor fixtures bundled for the Pi lane. The documentation commit changes no measured test inputs. Both timers ran with `--lane full --timeout-ms 600000 --budget-ms 3600000`. Each of the 285 source files below produced a `file-end` record; none timed out or was left unrun.

| Timer | Files | Failed files | Elapsed |
| --- | ---: | ---: | ---: |
| `pa-core` | 164 | 0 | 12m 40.892s |
| `pi-pa` | 121 | 1 | 26m 09.232s |
| Two full source lanes | 285 | 1 | **38m 50.124s** |

The source timers exclude root build/setup, drivers, Pi script tests and Claude Code tests. On verification commit `2408d06efa367b3305afbdc454941ff18faf327e`, **the full root suite reached all summaries in 42m 07s**, **2m 53s below the 45-minute target**, but exited 1 for the known PAP-406 Manager assertion. The three standalone workspace commands also reached their summaries, in 41m 20s combined. The fast lane passed in 1m 58s. These are one-host observations, not a green gate or performance guarantee. The earlier figures (17.4 min Core; Pi did not finish in 58 min) used a moving branch under overlapping load, so they are context rather than a controlled speedup comparison.

| Root verification stage | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Root drivers | 91 | 0 | 0 |
| Implementation boundary | 14 | 0 | 0 |
| `pa-core` | 2577 | 0 | 20 |
| `claudecode-pa` | 13 | 0 | 0 |
| `pi-pa` scripts | 26 | 0 | 0 |
| `pi-pa` source | 1951 | 1 | 37 |

The longest measured files were Pi `readonly-helper-contract.test.ts` (196.769 s), `pi-deploy.test.ts` (194.221 s), `prepared-native.test.ts` (121.217 s), `ordinary-local-development.test.ts` (117.168 s), `ticket-admin-native.test.ts` (110.930 s), and `pi-template-cli.test.ts` (104.331 s), followed by Core `document-handoff-review.test.ts` (98.999 s). These still test kept behavior. Profile before proposing a narrower or faster fixture; do not cut cases to meet the target.

| Baseline or first-pass issue | Decision and observation |
| --- | --- |
| Core artifact `render.test.ts` expected the unmaintained `completions/pa-core.fish` | Fixed to read `completions/ppa.fish`; passed. |
| Core artifact `session.test.ts` ran the retired OpenCode adapter leg | Removed the unsupported adapter leg and retained the wrong-owner assertion; passed. |
| Pi `analyst-workflow.test.ts`, pinned current Manager v2 launch | Reproduced during PAP-410 as a baseline failure: native Manager admission refuses the injected test adapter. PAP-406 then marked the case skipped; PAP-415 removes it with the Pi-native Manager. The installed workflow qualification case `analyst-v2-manager-observation` names this test and stays unmet until then. |
| Core `document-handoff-planning.test.ts`, prior load-sensitive Git timeouts | Kept the shared planning checks and removed only cases for the deleted staging command owner. The serial timing run passed; this does not prove the earlier flake is gone. |
| First timing pass: Core coordination worker and Pi native intake composition | Restored the path-spawned shared worker and updated the composition expectation. Both passed in the full rerun. |
| Pi `evidence-workspace-native.test.ts`, shared assigned path | One failure in the standalone Pi run; passed three isolated reruns and the root run. Keep the test and monitor; no cause or fix was established. |

Selection digests (the timer also binds the lockfile): Core `7128b413dfc7a931405abfc1aec2f304e73b48044a2e8278c4c0651bb8ac9585`, Pi `57d1c846d4d33efd01eebaeebbf7c710ac41af0a3aa97a941071ae9c538b3ae0`. File durations include the isolated child process. A timed file can contain pre-existing skipped cases; completion is not installed verification or UAT.

### pa-core · 164 files

Paths are relative to `packages/pa-core/`. All files completed with exit 0.

| File | Milliseconds |
| --- | ---: |
| `src/__tests__/activity.test.ts` | 499 |
| `src/__tests__/advisory-operation-result.test.ts` | 575 |
| `src/__tests__/advisory-runtime-integrity.test.ts` | 10489 |
| `src/__tests__/agent-api.test.ts` | 33255 |
| `src/__tests__/analyst-identity-composer.test.ts` | 651 |
| `src/__tests__/analyst-identity-origin.test.ts` | 1468 |
| `src/__tests__/analyst-identity.test.ts` | 914 |
| `src/__tests__/auto-coordination.test.ts` | 1131 |
| `src/__tests__/auto-draft-ticket-append.test.ts` | 4432 |
| `src/__tests__/auto-start.test.ts` | 1059 |
| `src/__tests__/background-ownership.test.ts` | 1045 |
| `src/__tests__/branch-cli.test.ts` | 2011 |
| `src/__tests__/builder-instruction-contract.test.ts` | 1076 |
| `src/__tests__/builder-orchestrator-mode-evaluator-contract.test.ts` | 1045 |
| `src/__tests__/builder-session-admission.test.ts` | 2982 |
| `src/__tests__/builder-session-lease.test.ts` | 5187 |
| `src/__tests__/builder-writer.test.ts` | 3875 |
| `src/__tests__/bulletins-trash.test.ts` | 1076 |
| `src/__tests__/cli-agent-api-utils.test.ts` | 1065 |
| `src/__tests__/cli-core-command.test.ts` | 7290 |
| `src/__tests__/codectx.test.ts` | 446 |
| `src/__tests__/config-script-dependencies.test.ts` | 1009 |
| `src/__tests__/dashboard-read.test.ts` | 1227 |
| `src/__tests__/delegate.test.ts` | 954 |
| `src/__tests__/deploy-cli-repository.test.ts` | 2667 |
| `src/__tests__/deploy-events.test.ts` | 1127 |
| `src/__tests__/deploy-status.test.ts` | 1305 |
| `src/__tests__/document-content-publication.test.ts` | 62656 |
| `src/__tests__/document-content-review.test.ts` | 9999 |
| `src/__tests__/document-deployment-sources.test.ts` | 693 |
| `src/__tests__/document-handoff-branch.test.ts` | 1755 |
| `src/__tests__/document-handoff-contract.test.ts` | 493 |
| `src/__tests__/document-handoff-git.test.ts` | 34503 |
| `src/__tests__/document-handoff-intake.test.ts` | 2882 |
| `src/__tests__/document-handoff-planning.test.ts` | 31353 |
| `src/__tests__/document-handoff-review.test.ts` | 98999 |
| `src/__tests__/document-package.test.ts` | 469 |
| `src/__tests__/document-reader-planned.test.ts` | 2174 |
| `src/__tests__/document-reader-summary.test.ts` | 787 |
| `src/__tests__/document-reader-worker.test.ts` | 3928 |
| `src/__tests__/document-reader.test.ts` | 5319 |
| `src/__tests__/evaluator.test.ts` | 1107 |
| `src/__tests__/evidence-workspace-config.test.ts` | 464 |
| `src/__tests__/execution-custody.test.ts` | 1477 |
| `src/__tests__/execution-plan.test.ts` | 2570 |
| `src/__tests__/formatters.test.ts` | 705 |
| `src/__tests__/git-validation.test.ts` | 455 |
| `src/__tests__/health.test.ts` | 813 |
| `src/__tests__/immutable-document-policy.test.ts` | 1043 |
| `src/__tests__/instruction-only-analyst.test.ts` | 840 |
| `src/__tests__/interactions-catalogue.test.ts` | 613 |
| `src/__tests__/interactions-contract.test.ts` | 448 |
| `src/__tests__/interactions-discovery.test.ts` | 819 |
| `src/__tests__/interactions-pap327.test.ts` | 504 |
| `src/__tests__/interactions-ticket.test.ts` | 6086 |
| `src/__tests__/knowledge.test.ts` | 752 |
| `src/__tests__/launch-lifecycle.test.ts` | 1959 |
| `src/__tests__/lean-immutable-primer.test.ts` | 2046 |
| `src/__tests__/linked-branch-lifecycle.test.ts` | 4634 |
| `src/__tests__/local-git-effects.test.ts` | 1538 |
| `src/__tests__/local-source-diagnostic.test.ts` | 572 |
| `src/__tests__/local-source-failure.test.ts` | 580 |
| `src/__tests__/local-source-file.test.ts` | 698 |
| `src/__tests__/mode-capabilities.test.ts` | 1005 |
| `src/__tests__/operator-terminal.test.ts` | 1111 |
| `src/__tests__/orchestration-report-template.test.ts` | 1081 |
| `src/__tests__/ordinary-resume.test.ts` | 1259 |
| `src/__tests__/ordinary-task-baseline.test.ts` | 22008 |
| `src/__tests__/organizer-plan.test.ts` | 559 |
| `src/__tests__/pap-156-status-characterization.test.ts` | 2534 |
| `src/__tests__/pap-157-status-tasks.test.ts` | 1261 |
| `src/__tests__/paths-documents.test.ts` | 480 |
| `src/__tests__/paths.test.ts` | 488 |
| `src/__tests__/phase-report.test.ts` | 695 |
| `src/__tests__/pi-runtime-contracts.test.ts` | 1104 |
| `src/__tests__/planned-actual.test.ts` | 971 |
| `src/__tests__/planning-budget.test.ts` | 838 |
| `src/__tests__/prepared-workflow.test.ts` | 1037 |
| `src/__tests__/primer-artifact-routing.test.ts` | 713 |
| `src/__tests__/primer-builder-session.test.ts` | 687 |
| `src/__tests__/primer-handoff.test.ts` | 673 |
| `src/__tests__/primer.test.ts` | 1289 |
| `src/__tests__/project-command-catalogue-files.test.ts` | 544 |
| `src/__tests__/project-command-catalogue.test.ts` | 579 |
| `src/__tests__/project-sensitive-policy.test.ts` | 3343 |
| `src/__tests__/public-unit-exports.test.ts` | 1142 |
| `src/__tests__/public-web-content-source.test.ts` | 938 |
| `src/__tests__/public-web-reader.test.ts` | 3229 |
| `src/__tests__/public-web-transport.test.ts` | 1490 |
| `src/__tests__/public-web-workers.test.ts` | 3367 |
| `src/__tests__/readonly-document-profile.test.ts` | 1480 |
| `src/__tests__/readonly-helper-cli.test.ts` | 4748 |
| `src/__tests__/recovery-inspection.test.ts` | 777 |
| `src/__tests__/registry.test.ts` | 1867 |
| `src/__tests__/repo-contract-authority.test.ts` | 7671 |
| `src/__tests__/repo-health.test.ts` | 472 |
| `src/__tests__/repo-setup.test.ts` | 5773 |
| `src/__tests__/repos.test.ts` | 1091 |
| `src/__tests__/repository-admission.test.ts` | 20537 |
| `src/__tests__/repository-finalization.test.ts` | 35883 |
| `src/__tests__/repository-isolation.test.ts` | 1098 |
| `src/__tests__/repository-write-guard.test.ts` | 473 |
| `src/__tests__/review-bundle-template.test.ts` | 5708 |
| `src/__tests__/review-contract.test.ts` | 682 |
| `src/__tests__/rogue-one-config.test.ts` | 2520 |
| `src/__tests__/rogue-one-paired-resources.test.ts` | 595 |
| `src/__tests__/rogue-one.test.ts` | 732 |
| `src/__tests__/runtime-preference.test.ts` | 1055 |
| `src/__tests__/runtime-retirement.test.ts` | 1300 |
| `src/__tests__/safety-policy.test.ts` | 873 |
| `src/__tests__/security-policy.test.ts` | 503 |
| `src/__tests__/selected-config-compatibility.test.ts` | 1781 |
| `src/__tests__/semantic-briefing.test.ts` | 615 |
| `src/__tests__/semantic-candidate-discovery.test.ts` | 706 |
| `src/__tests__/semantic-source-inventory.test.ts` | 606 |
| `src/__tests__/sensitive-patterns.test.ts` | 449 |
| `src/__tests__/session-candidates.test.ts` | 621 |
| `src/__tests__/session-interaction.test.ts` | 429 |
| `src/__tests__/session-objectives.test.ts` | 537 |
| `src/__tests__/signal.test.ts` | 764 |
| `src/__tests__/skills.test.ts` | 690 |
| `src/__tests__/source-content-security.test.ts` | 481 |
| `src/__tests__/task-snapshot.test.ts` | 1540 |
| `src/__tests__/teams.test.ts` | 1041 |
| `src/__tests__/template-cli.test.ts` | 2094 |
| `src/__tests__/template-consumer-roundtrip.test.ts` | 6712 |
| `src/__tests__/template-document-diagnostics.test.ts` | 2087 |
| `src/__tests__/template-documents.test.ts` | 3121 |
| `src/__tests__/template-provenance.test.ts` | 638 |
| `src/__tests__/template-registry.test.ts` | 670 |
| `src/__tests__/template-service.test.ts` | 2580 |
| `src/__tests__/template-ticket-compatibility.test.ts` | 4621 |
| `src/__tests__/ticket-admin-context.test.ts` | 4951 |
| `src/__tests__/ticket-admin-service.test.ts` | 6388 |
| `src/__tests__/ticket-branch-observation.test.ts` | 2337 |
| `src/__tests__/ticket-comment-admission.test.ts` | 3459 |
| `src/__tests__/ticket-create-intent.test.ts` | 3920 |
| `src/__tests__/ticket-handoff-intent.test.ts` | 7322 |
| `src/__tests__/ticket-ordinary-reference.test.ts` | 4258 |
| `src/__tests__/ticket-ownership-diagnostics.test.ts` | 2070 |
| `src/__tests__/ticket-planning-intent.test.ts` | 5945 |
| `src/__tests__/ticket-report.test.ts` | 5142 |
| `src/__tests__/ticket-status.test.ts` | 13037 |
| `src/__tests__/tickets-bulletins.test.ts` | 1217 |
| `src/__tests__/tickets-parity.test.ts` | 2604 |
| `src/__tests__/time.test.ts` | 411 |
| `src/__tests__/treehouse-ticket-concurrency.test.ts` | 10614 |
| `src/__tests__/treehouse.test.ts` | 480 |
| `src/__tests__/validation-executor.test.ts` | 3930 |
| `src/__tests__/workflow-adoption.test.ts` | 2954 |
| `src/__tests__/workflow-cli.test.ts` | 618 |
| `src/__tests__/workflow-consumer.test.ts` | 704 |
| `src/__tests__/workflow-contract.test.ts` | 707 |
| `src/__tests__/workflow-document-continuation.test.ts` | 12567 |
| `src/__tests__/workflow-owner-integration.test.ts` | 40700 |
| `src/__tests__/workflow-resources.test.ts` | 3542 |
| `src/__tests__/workflow-startup.test.ts` | 1725 |
| `src/__tests__/workflow-state.test.ts` | 12810 |
| `src/artifacts/__tests__/feedback.test.ts` | 854 |
| `src/artifacts/__tests__/manifest.test.ts` | 621 |
| `src/artifacts/__tests__/policy.test.ts` | 528 |
| `src/artifacts/__tests__/private-release-json.test.ts` | 538 |
| `src/artifacts/__tests__/render.test.ts` | 1199 |
| `src/artifacts/__tests__/session.test.ts` | 43086 |

### pi-pa · 121 files

Paths are relative to `packages/pi-pa/`. All files completed with exit 0 except the named PAP-406 exception.

| File | Milliseconds |
| --- | ---: |
| `src/__tests__/advisory-runtime.test.ts` | 1478 |
| `src/__tests__/analyst-identity-adapter.test.ts` | 2525 |
| `src/__tests__/analyst-identity-launch.test.ts` | 4920 |
| `src/__tests__/analyst-identity-session.test.ts` | 3027 |
| `src/__tests__/analyst-identity-ticket.test.ts` | 2099 |
| `src/__tests__/analyst-workflow.test.ts` (PAP-406 failure) | 16385 |
| `src/__tests__/axi-browser-routing.test.ts` | 454 |
| `src/__tests__/axi-mcp-observation.test.ts` | 574 |
| `src/__tests__/axi-policy.test.ts` | 7395 |
| `src/__tests__/builder-manager-ordinary.test.ts` | 2762 |
| `src/__tests__/builder-manager-owner.test.ts` | 1142 |
| `src/__tests__/builder-manager-roster.test.ts` | 2649 |
| `src/__tests__/builder-manager-startup.test.ts` | 937 |
| `src/__tests__/builder-phase-commit.test.ts` | 5634 |
| `src/__tests__/builder-phase-intake.test.ts` | 60642 |
| `src/__tests__/child-reconciliation.test.ts` | 16917 |
| `src/__tests__/deployment-startup-diagnostics.test.ts` | 10326 |
| `src/__tests__/document-session.test.ts` | 909 |
| `src/__tests__/evidence-workspace-cli.test.ts` | 12178 |
| `src/__tests__/evidence-workspace-native.test.ts` | 6602 |
| `src/__tests__/evidence-workspace.test.ts` | 4418 |
| `src/__tests__/execution-diagnostics.test.ts` | 3097 |
| `src/__tests__/foreground-terminal-publication.test.ts` | 927 |
| `src/__tests__/git-state-recorder.test.ts` | 2929 |
| `src/__tests__/guarded-readback.test.ts` | 2929 |
| `src/__tests__/herdr-exit-cleanup.test.ts` | 14047 |
| `src/__tests__/herdr-lifecycle.test.ts` | 478 |
| `src/__tests__/herdr-peer-exchange.test.ts` | 466 |
| `src/__tests__/herdr-protocol-conformance.test.ts` | 424 |
| `src/__tests__/implement-effect-executor.test.ts` | 454 |
| `src/__tests__/implement-effect-pilot.test.ts` | 924 |
| `src/__tests__/interactions-discovery-native.test.ts` | 1099 |
| `src/__tests__/interactions-ticket-native.test.ts` | 5474 |
| `src/__tests__/launch-boundary.test.ts` | 952 |
| `src/__tests__/local-image-type.test.ts` | 1994 |
| `src/__tests__/local-read-paths.test.ts` | 926 |
| `src/__tests__/local-review-contract.test.ts` | 1483 |
| `src/__tests__/local-source-security.test.ts` | 8326 |
| `src/__tests__/matrix-compatibility.test.ts` | 1000 |
| `src/__tests__/mode-capability-session.test.ts` | 7626 |
| `src/__tests__/native-execution-administration.test.ts` | 900 |
| `src/__tests__/native-execution-evidence.test.ts` | 1634 |
| `src/__tests__/native-execution-session-log.test.ts` | 908 |
| `src/__tests__/nixos-prerequisites.test.ts` | 1468 |
| `src/__tests__/ordinary-local-development.test.ts` | 117168 |
| `src/__tests__/organizer-repair-run.test.ts` | 1983 |
| `src/__tests__/pap-156-characterization.test.ts` | 2999 |
| `src/__tests__/pap-167-retry-smoke.test.ts` | 451 |
| `src/__tests__/pi-adapter.test.ts` | 3929 |
| `src/__tests__/pi-agent-context.test.ts` | 2874 |
| `src/__tests__/pi-background-runner.test.ts` | 32988 |
| `src/__tests__/pi-bare-builder.test.ts` | 3741 |
| `src/__tests__/pi-cli-startup.test.ts` | 3634 |
| `src/__tests__/pi-context-reader-ui.test.ts` | 1930 |
| `src/__tests__/pi-context-ticket.test.ts` | 4655 |
| `src/__tests__/pi-context-ui.test.ts` | 1117 |
| `src/__tests__/pi-deploy.test.ts` | 194221 |
| `src/__tests__/pi-dirty-borrow-approval.test.ts` | 1156 |
| `src/__tests__/pi-execution-custody.test.ts` | 3198 |
| `src/__tests__/pi-extension-composition.test.ts` | 3824 |
| `src/__tests__/pi-git-context.test.ts` | 3526 |
| `src/__tests__/pi-native-host.test.ts` | 3570 |
| `src/__tests__/pi-phase-report.test.ts` | 2873 |
| `src/__tests__/pi-phase3.test.ts` | 3440 |
| `src/__tests__/pi-planned-actual.test.ts` | 17796 |
| `src/__tests__/pi-prepared-workflow.test.ts` | 11434 |
| `src/__tests__/pi-primer-transport.test.ts` | 3896 |
| `src/__tests__/pi-question.test.ts` | 2338 |
| `src/__tests__/pi-template-cli.test.ts` | 104331 |
| `src/__tests__/pi-template-tool.test.ts` | 22197 |
| `src/__tests__/pi-todo.test.ts` | 3107 |
| `src/__tests__/pi-treehouse.test.ts` | 52883 |
| `src/__tests__/pi-validation-executor.test.ts` | 4061 |
| `src/__tests__/pi-workflow-decision.test.ts` | 2935 |
| `src/__tests__/pi-workflow-runtime.test.ts` | 83653 |
| `src/__tests__/prepared-native.test.ts` | 121217 |
| `src/__tests__/private-release-tool.test.ts` | 3674 |
| `src/__tests__/process-identity.test.ts` | 4395 |
| `src/__tests__/project-command-catalogue-execution.test.ts` | 4666 |
| `src/__tests__/project-command-contract.test.ts` | 1162 |
| `src/__tests__/project-command-source.test.ts` | 2584 |
| `src/__tests__/project-dashboard-branch-details.test.ts` | 6427 |
| `src/__tests__/project-dashboard-diff-hunks.test.ts` | 934 |
| `src/__tests__/project-dashboard-server.test.ts` | 1121 |
| `src/__tests__/project-dashboard-sessions.test.ts` | 986 |
| `src/__tests__/project-dashboard-worktrees.test.ts` | 953 |
| `src/__tests__/project-test-env-input.test.ts` | 471 |
| `src/__tests__/project-test-invocation.test.ts` | 412 |
| `src/__tests__/public-web-launch.test.ts` | 2884 |
| `src/__tests__/read-publication.test.ts` | 5800 |
| `src/__tests__/readonly-document-profile.test.ts` | 3271 |
| `src/__tests__/readonly-helper-contract.test.ts` | 196769 |
| `src/__tests__/repo-setup-native.test.ts` | 10464 |
| `src/__tests__/repository-isolation-adapter.test.ts` | 1249 |
| `src/__tests__/repository-isolation-launch.test.ts` | 3168 |
| `src/__tests__/requirements-tool-parity.test.ts` | 4109 |
| `src/__tests__/review-preflight.test.ts` | 2816 |
| `src/__tests__/review-worktree-contract.test.ts` | 15718 |
| `src/__tests__/runtime-normalization.test.ts` | 910 |
| `src/__tests__/runtime-start-gate.test.ts` | 1247 |
| `src/__tests__/selected-pi-launch.test.ts` | 2017 |
| `src/__tests__/selected-resource-host.test.ts` | 12541 |
| `src/__tests__/selected-resource-read.test.ts` | 3466 |
| `src/__tests__/session-cli.test.ts` | 3385 |
| `src/__tests__/session-dashboard-cli.test.ts` | 5924 |
| `src/__tests__/session-dashboard-server.test.ts` | 1548 |
| `src/__tests__/session-herdr-budget.test.ts` | 438 |
| `src/__tests__/session-herdr.test.ts` | 962 |
| `src/__tests__/session-inventory.test.ts` | 957 |
| `src/__tests__/session-view.test.ts` | 983 |
| `src/__tests__/source-composition-boundary.test.ts` | 2857 |
| `src/__tests__/terminal-reconciliation.test.ts` | 8428 |
| `src/__tests__/ticket-admin-native.test.ts` | 110930 |
| `src/__tests__/ticket-recovery.test.ts` | 23833 |
| `src/__tests__/ticket-status-native.test.ts` | 25077 |
| `src/__tests__/ticket-worktree-exit.test.ts` | 11793 |
| `src/__tests__/ticket-worktree-return.test.ts` | 11472 |
| `src/__tests__/treehouse-runtime.test.ts` | 961 |
| `src/__tests__/workflow-config.test.ts` | 14330 |
| `src/__tests__/workflow-startup.test.ts` | 2938 |
| `src/__tests__/workspace-disclosure.test.ts` | 918 |
