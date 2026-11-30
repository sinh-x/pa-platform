# Fast CI gate: shadow only (PAP-360)

**No fast merge route is enabled.** `CI / test` on the current exact PR merge
candidate remains the full hosted requirement. `CI / fast-shadow` is advisory,
even when green. Neither check grants review approval, ticket closeout, release
permission or human acceptance. No ruleset, required check, credential, version
bump or release writer changes accompany this shadow implementation.

## Phases and eligibility

1. **Shadow:** full and fast jobs run for the same PR event/merge ref, and for
   every `develop`/`main` push. Full CI is never conditionally omitted. Common
   steps use YAML anchors, so commands and budgets cannot drift independently.
   The source suites remain serial inside each job; separate hosted runners
   compare the two lanes. Extra runner use/queue time is a shadow cost.
2. **Qualify in this repository:** use draft PRs for paired full/shadow hosted
   runs; keep all source work in the PAP-360 ticket worktree. Collect at least
   five paired samples over at least three exact candidate tuples. Any later
   enforcement fixtures need explicitly authorized isolated test refs and rules
   that cannot affect live `develop`/`main` or release writers. Do not create
   another repository. Test the negative cases below; local contract tests and
   ordinary shadow runs do not establish active-policy enforcement.
3. **Cutover:** only after successful qualification, independent review and Sinh's
   separate exact approval. A positive owner-controlled verdict/merge boundary
   and pre-effect release hold must be proven first. Candidate-controlled
   workflows, including this summary, are not that boundary.

The proposed eventual pilot is an explicitly opted-in, internal, audited inert
documentation-only PR to `develop`, with one unresolved integration at a time.
**The current trusted path allowlist is empty** (`shadowPolicy` in
`scripts/dev/ci-fast-shadow.mjs`); there is no eligibility evaluator or trusted
publisher installed. Shadow runs on other changes are comparison data, never
eligibility approval. Audit exact documentation consumers before adding paths.
Unknown/new paths, forks, no opt-in, mixed changes, deletions, renames, symlinks,
`main`, runtime/security/native authority, dependencies/toolchain, generated
files, tests/inventory, CI/policy and release changes require full pre-merge
validation. This ticket's CI implementation is itself a high-risk/full-required
change, not an eligible fast-merge sample. Uncertain eligibility fails closed.

## Check matrix and deferral ownership

| Check | Shadow | Full hosted `CI / test` | Additional owner/boundary |
| --- | --- | --- | --- |
| Recursive checkout, pinned fish, Node/pnpm versions, frozen dependencies, extension source pins | Same shared steps | Required | CI maintainer; unavailable infrastructure is not source success |
| Typecheck and build | Same shared steps | Required | CI maintainer |
| Repository pairing/config-first fixtures | Same shared step | Required | Not actual operator-local configuration pairing |
| Generated completion diff, all three fish syntax checks, unchanged timing limits | Same shared steps | Required | A timing failure fails the job, not a waived check |
| Root test drivers | All | All | CI maintainer |
| Core source files | PAP-357 selected seven | All code inventory | CI maintainer; every omitted file explicitly deferred to exact full candidate before merge |
| OpenCode source, Pi script tests, runtime-host source | All current entries | All | CI maintainer |
| Pi source files | PAP-357 selected four, including portable workflow entry | All code inventory | CI maintainer; same explicit deferral route |
| Core/Pi manual inventory (including original native workflow entry) | Not run | Not run | Ticket qualification owner: root `corepack pnpm test` in supported immutable toolchain; retain native cases |
| Actual selected-config pairing | Not run | Not run | Configuration owner: applicable `verify:paired-config -- --require-origin-develop` and `test:paired` |
| Immutable sandbox, installed smoke, selected-host reader | Not certified | Not certified | Native/installation owner: [ordinary development](ordinary-local-development.md), `verify:selected-pi-reader` where applicable |
| Nix/package/release qualification | Not run | Separate | Release owner: [release process](release-process.md); no source-CI waiver |
| Independent review, human UAT, ticket closeout | Not granted | Not granted | Respective reviewer/operator; no inference from CI |

Run `corepack pnpm test:develop-fast --list` for the current prototype selection.
The hosted `shadow-inventory` step records every selected, deferred and manual
Core/Pi entry, the shared full-lane suites, per-file hashes and input hashes.
New Core/Pi code tests default to deferred/full, not selected or silently omitted.
Portable replacements retain their separate original manual entries/reasons.
Inventory rows are **planned commands**, not claims that cases passed. Actual
step outcomes and individual suite skips remain in named step logs. Missing,
unexpected or unreviewed skips cannot qualify a future pilot; even a completely
successful shadow run does not certify a zero-skip full pass.

The runner retains its own build as well as the shared workflow build to preserve
the public prototype's fresh-build contract. Its measured cost is part of shadow
latency; do not introduce an unqualified build-reuse switch to hit a target.

## Candidate identity and trust

Both jobs use the same event, PR head H, base B and merge checkout M. The shadow
inventory records checkout tree, repository, run/attempt, workflow/lockfile/
manifest/runner and file hashes. For PRs, M must have exactly B then H as parents;
for pushes, checkout must match the event SHA/head. Tracked changes and
non-ignored untracked files fail evidence delivery. Ignored generated outputs
are not byte-attested; each job builds fresh rather than reusing another run's
output. Inventory is rehashed at close; missing or changed input fails delivery.
These are consistency checks inside candidate-controlled code, not an authentic
merge verdict. Do not run the hosted evidence script as a substitute for native
GitHub evidence. No test output bodies or new artifact upload path are added.

The inherited concurrency key includes workflow, event, PR/head/merge candidate;
only exact duplicates cancel each other. A stale rerun cannot cancel current
coverage, and pushes retain every run. A base update invalidates earlier evidence
regardless of unchanged H. Obtain fresh current-base checks; the PR event list
does not promise automatic base-only refresh. No `merge_group` route exists.
Checkout credentials are not persisted; permissions remain `contents: read`.
No `pull_request_target`, secrets, privileged writer, labels granting authority,
cache-based evidence reuse or direct-push bypass is introduced. Fork workflows
are still untrusted code, receive no new privileged credentials and cannot grant
policy authority. Repository settings must separately restrict workflow token
permissions and secret exposure; YAML is not proof of effective enforcement.

## Hosted qualification and activation blockers

Retain every attempt, not only healthy samples: H/B/M/tree, actual checkout,
event/run/attempt, workflow/toolchain/image, per-step outcomes, individual skips,
queue time and job duration for both lanes. Proposed feedback bar (not a promise):
at least five healthy comparable fast jobs across three eligible tuples, each
at most ten minutes from job start and faster than its paired full job. Disclose
slow/failed/cancelled attempts and explain exclusions before recommending bounds.
The historical 3m21s PAP-357 trial is one observation on another candidate.

Before activation, repository/release owners must demonstrate all of:

- Exact allowed internal develop opt-in versus fork, mixed/unknown path,
  rename/deletion/symlink, no opt-in and main negatives. Verify actual effective
  branch/ruleset required check publisher/app, positive success only (not skipped
  or neutral), fresh H/B/M at merge, applicable review, and every UI/API/direct
  push path. Never assume YAML makes `test` a required check.
- H and B updates, merge races, stale reruns, wrong publisher/look-alike checks,
  missing/deferred/failed/cancelled/timed-out outcomes. No stale evidence may
  transfer; a race at merge needs an enforced atomic boundary, not a prior read.
- One durable outstanding pilot reservation. Resolve actual integrated SHA/tree,
  arrange exact full run even when push delivery is suppressed, and handle bot
  version-bump descendants without granting bypass credentials. Proposed bounds:
  full starts within 15 minutes and ends within 120 minutes; approve only after
  measurement. A later SHA or a green branch dashboard cannot settle an earlier
  obligation.
- Every supported tag/publication writer denies unqualified source **before any
  effect**, including the existing manual tag-before-main path. Main CI or a
  post-tag Nix run is too late as the sole guard. Preserve applicable release
  qualification and operator authority; no release redesign is bundled here.
- Failure/missing delivery/wrong tree/late evidence suspends new fast admission
  and holds release. CI owner retains the failure and reconciles the original
  subject. Exact infrastructure rerun, reviewed revert or forward fix uses full
  validation; do not reset develop or erase history. Repository owner disables
  pilot admission and readbacks/negative-tests full-only rollback; release owner
  keeps unresolved holds. Explicit owner re-enable is required.

Full PR coverage is the current policy. Immediate exact integrated-SHA full
coverage is the proposed deferral path only after approval; scheduled runs are
telemetry (can miss superseded SHAs), pre-release alone is too late to detect
integration defects, and local checks cannot replace hosted evidence. Until
trusted enforcement and publication controls are proven compatible with existing
automation, remain shadow-only. Sinh selected a single-repository continuation:
ordinary draft PR/Actions shadow evidence can proceed here. Test-only rule,
merge-path and tag/publication scenarios still need an explicit safe scope and
owner approval before effects; the instruction to stay in one repository is not
approval to alter live policy or publish a test release. If an equivalent,
non-live test cannot be isolated here, record that criterion as unverified and
keep activation blocked rather than create another repository or waive it.

## Same-repository qualification findings

The initial exact-candidate comparison on [PR #207, run 46165780278](https://github.com/sinh-x/pa-platform/actions/runs/46165780278)
completed shadow in **4m38s** and full hosted CI in **38m17s**. Both checked out
`de59741f7d0fb1f231e65a3bf0a6172dea10e8a1` (H `4b63d262`, B `a0e8858a`).
The narrower lane retained one existing case skip; full hosted retained 49.
This high-risk implementation tuple is not five representative eligible samples
or a zero-skip/native/installed/UAT pass, and later source changes need fresh CI.

Sinh separately approved isolated test refs/rules in this same repository.
Synthetic PRs #208–#219 used only `qualification/PAP-360-*`; one temporary strict
rule matched exactly `qualification/PAP-360-base`, with no bypass actors and the
existing GitHub Actions app (15368) as expected publisher. Results:

| Native fixture | Observed result | Qualification consequence |
| --- | --- | --- |
| Missing, failed, manually cancelled, wrong-publisher check | Merge denied (405); test base unchanged | Expected app rejects a same-name user status, but not every look-alike |
| Old expected head after an update | Merge denied (409); new failing head also denied (405) | Bind the requested head; historical success does not qualify a new head |
| Historical rerun while new head is running | Old attempt completed; current run remained running until separately cancelled | Fixture concurrency isolates those exact revisions, not every production merge path |
| Changed-tree base advance with settled behind candidate | Merge denied (405) | Obtain fresh current-base evidence |
| Base advanced but trees identical | Test-only merge allowed despite strict mode | Do not assume strict mode is an atomic reservation of the exact B tuple |
| Required job skipped | Test-only merge allowed ([run 46233747277](https://github.com/sinh-x/pa-platform/actions/runs/46233747277)) | A required context/app does **not** enforce positive success only |
| Candidate edits its workflow to omit validation, retaining context/app | Test-only merge allowed ([run 46233864854](https://github.com/sinh-x/pa-platform/actions/runs/46233864854)) | Expected GitHub Actions app is **not** proof of a candidate-independent producer |
| One-minute job deadline | Native conclusion `cancelled`, deadline annotation; merge denied (405) | Preserve native outcome and cause, not an invented `timed_out` check result |
| Temporary rule changed to full-required fixture context | Fast-only fixture success denied (405) | Demonstrates test-rule delivery only, not real full-source coverage or production rollback |

These are platform-behavior counterexamples, **not an activated gate or successful
AC1–AC6 qualification**. In particular, the skipped and spoofed green results
block cutover. The maintained synthetic input is
`scripts/dev/fixtures/pap360-rule-workflow.yml`; it is outside `.github/workflows`
and has no live trigger. It checks a marker, not PA software. Failed/cancelled/
skipped runs and test PR history are retained; the created rule and 13 temporary
refs were removed, unmerged fixture PRs closed, and live branch/rule/tag snapshots
read back unchanged. PR #207 was not merged by these tests.

GitHub [documents required-workflow rules](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-workflows-to-pass-before-merging)
at organization/enterprise level. That is not an established owner-pinned route
for this user-owned repository. No organization migration, second repository,
new credentials or privileged check writer was installed. Within this same repo,
the repository/release owners must still choose and approve a candidate-independent
producer/merge boundary, deferred-integration ownership and pre-effect release
controls, then qualify their negative cases. Do not solve the trust gap by
privileged execution of PR-controlled code or by a broad administrator bypass.
Until those prerequisites and representative samples exist, retain shadow-only.

## What ticket owners may do now

- For local partial feedback: `corepack pnpm test:develop-fast`; inspect skips
  and omitted inventory. It is not the common hosted checks.
- For full hosted source coverage: current exact `CI / test`; wait for all real
  outcomes and required reviews before merging. `fast-shadow` only starts earlier
  investigation/review; it never permits fast-only merge or ticket completion.
- For manual/native/selected-host/release work: use the applicable commands and
  owners above. Report software validation separately from human acceptance.
- On shadow failure: diagnose the named step and retain the run. Do not waive
  full CI, add broad credentials or disable the full job. An owner can remove the
  advisory job to stop shadow cost without activating any alternate merge path.

See [CI reliability](ci-reliability.md) for the standing merge/exception policy and
[local regression](local-regression.md) for prototype scope and isolation limits.
