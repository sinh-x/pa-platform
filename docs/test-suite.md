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

## Choose a lane

| Lane | Use | Scope |
| --- | --- | --- |
| `corepack pnpm test:local pi-pa --file src/__tests__/pi-todo.test.ts` | Single-file iteration or timing | Source runner with isolated state. Use `pa-core` or `pi-pa`; paths are package-relative. Use `--lane full` for manual-only files. |
| `corepack pnpm test:develop-fast` | Everyday check before integration | Root drivers, seven Core source entries, Pi script tests and four Pi source entries. `--list` shows selection without execution. |
| `corepack pnpm test:code` | Broad code regression / release CI lane | All code-lane Core and Pi entries, including their portable replacements; not the manual or installed gate. |
| `corepack pnpm test` | Complete root gate | Root drivers and workspace gates, including manual source entries. The runner stops at a failing stage. To see all package outcomes, also run each package's `test` entry independently even on a prior failure. |

Use the build, Pi bundle, isolation and cleanup steps in [Local regression feedback](local-regression.md). See [CI test lanes](fast-ci-gate.md) for the hosted selection policy. PAP-410 did not change the fast selection, concurrency, or timeouts. The manual-integration inventory no longer names the removed document workspace suite.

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
