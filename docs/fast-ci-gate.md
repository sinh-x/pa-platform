# CI test lanes: fast develop integration, full release (`main`)

`CI / test` is one job with one stable check context, so required-check
configuration does not depend on which suite an event selects. The lane is chosen
from the event, not from changed paths, labels or candidate-supplied markers:

| Event | Lane | Code suite |
| --- | --- | --- |
| `pull_request` with base `develop` | Develop integration | Selected fast suite (`pnpm run test:develop-fast`) |
| `push` to `develop` | Develop integration | Selected fast suite |
| `pull_request` with base `main` | Release | Full code inventory (`pnpm run test:code`) |
| `push` to `main` | Release | Full code inventory |

`scripts/dev/select-ci-suite.sh` is the only selector. It maps
`github.event.pull_request.base.ref`/`github.ref_name` to `fast` or `full`, writes
`suite` to the step output, and exits nonzero for any other event or branch. No
path filters, labels, trailers or eligibility evaluator can weaken the lane. Both
lanes stay in the same job, so a green `test` always names the suite it ran.

The shared checks are unchanged for both lanes: recursive read-only checkout,
pinned fish provisioning, Node/pnpm pinning, frozen dependency installation,
extension-source validation, typecheck, build, repository pairing fixtures,
generated completion diff, fish syntax and fish timing. They run before either
suite so a short-check failure is reported early.

## Why the split

The full code inventory took **49m30s** in hosted `test` on
[PR #250, run 1136](https://github.com/sinh-x/pa-platform/pull/250) with a
90-minute job budget. Most develop integrations do not need that per-PR cost;
release `main` still does. Develop integration therefore runs the selected fast
suite, and the release lane keeps the complete inventory.

## Cost and obligation split

| | Develop integration | Release |
| --- | --- | --- |
| Step | `fast-tests` (25-minute budget) | `code-tests` (60-minute budget) |
| Observed hosted time | 4m54s job, 158s suite (run 48013651782) | 49m30s suite on the last develop PR before the split (PR #250) |
| Core/Pi source | Seven selected Core files, four selected Pi entries | Every discovered code file plus the portable workflow entry |
| OpenCode, Pi scripts, runtime-host | All current entries | All |
| Root drivers | All | All |
| Manual integration inventory | Not run | Not run |
| Nix packaging | Not run | Not run (separate `main` packaging workflow) |

The fast lane is **not** a subset that certifies release readiness. Deferred
entries are owed:

- on the release lane (pull request or push to `main`), before a release merge;
- locally via `corepack pnpm test:code`, and through the full manual gate
  `corepack pnpm test` in the supported immutable sandbox toolchain;
- plus the unchanged operator-local paired-config, installed, selected-host,
  independent-review and human-UAT routes.

The develop lane's own `lane-inventory` step records every selected, deferred and
manual Core/Pi entry, the shared suites, per-file hashes and lane input hashes in
the job summary, so reviewers can see what was not run. Inventory rows are
planned commands, never claims that cases passed; individual skips stay in the
named test-step log.

## Honest outcomes

- `CI / test` green on a develop PR means the selected suite and shared checks
  passed. It does not mean the deferred inventory passed, and it is not release,
  packaging, installed-runtime or human-UAT qualification.
- The unselected suite is reported as `skipped`/`unverified` in the summary. It
  is never rendered as a pass, and `continue-on-error` is not used anywhere.
- A missing, failed, cancelled or timed-out step is not a pass. The always-run
  summary records event, run attempt, head/base, checked-out SHA, required lane and
  each named step outcome.
- If lane selection fails (unknown event or branch), the job fails closed before
  any suite runs.

## Retained risks

- **Deferred failures surface late.** A develop integration can merge with a
  broken deferred test that only the release lane or a local full run detects.
  That is the accepted trade for develop PR latency; it does not reduce release
  requirements.
- **YAML is not enforcement.** Repository settings still decide whether `CI /
  test` is required for `develop` and `main`, and for which app. PAP-360's isolated
  qualification observed that a skipped required job, a candidate-edited
  workflow retaining the same context, and an identical-tree base advance could
  still merge on a test rule. Those findings are about platform behavior and
  remain applicable: the workflow file cannot prove its own enforcement, and a
  PR can edit it. Owner-side ruleset and review controls remain the real boundary.
- **Hosted confirmation is partial.** The develop lane is confirmed: push run
  [48013651782](https://github.com/sinh-x/pa-platform/actions/runs/48013651782)
  (`1a4e425`) selected `fast`, ran all seven fast stages and finished `test` in
  **4m54s** with the full-inventory step skipped. The previous develop push runs
  took 38m59s and 39m00s. The release lane's `full` selection is covered by
  contract tests and the same selector, but no hosted `main` event has exercised
  it since this change; a release PR is the first real observation.

## Rollback

Revert the workflow, selector and inventory commits. The previous advisory
`fast-shadow` job, its harness (`scripts/dev/ci-fast-shadow.mjs`), its contract
test and the `pap360` rule fixture are retired in git history rather than kept as
dead code; they were advisory evidence and never a merge gate. `test:code`
remains the full inventory command throughout, so a rollback is a workflow change
only.

Restoring full coverage on every develop PR is the conservative fallback if a
deferred-suite failure reaches `develop` more than once, or if a develop-lane
green is being treated as release evidence.

## History

PAP-357 added the selected-suite runner as an opt-in prototype; PAP-360 added it
as an advisory `fast-shadow` job that ran alongside full `CI / test` on the same
candidate, compared the two lanes, and recorded the inventory. On
[PR #207, run 46165780278](https://github.com/sinh-x/pa-platform/actions/runs/46165780278)
the shadow lane finished in 4m38s and full CI in 38m17s on the same checkout
(`de59741f`), with 1 and 49 existing case skips respectively. That tuple was
high-risk implementation work, not a green-lane qualification sample.

Sinh then requested this adoption directly: fast only for develop integration,
full retained for release `main`. The shadow job no longer had a role — with
develop running the fast suite, it could not compare lanes without re-running the
full inventory that this change removes — so it is retired.

The first hosted attempt (`19fc663`, run
[48013495417](https://github.com/sinh-x/pa-platform/actions/runs/48013495417))
ran the selector before `actions/checkout` and failed the lane step with exit 127
in an empty workspace. It was corrected in `1a4e425` by moving the step directly
after checkout, and the workflow contract test now pins that ordering. The failed
run is retained; it is not a passing check or an infrastructure exception.

See [CI reliability](ci-reliability.md) for the standing merge and exception
policy, [local regression](local-regression.md) for the local fast-lane entry and
isolation limits, and [release process](release-process.md) for the release gate.
