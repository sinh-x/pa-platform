# PAP-448 · Pi packaging and interface baseline

> **Historical baseline.** Operator decision c-20261217110421531 superseded
> the proposed pi-custom verification and pairing design below. PA now uses
> system Pi from PATH. See [current recovery guidance](pi-pa.md#system-pi-recovery-and-rollback).
> The diagnostic scripts and tests referenced below are preserved at commit
> `ac3c321` under `scripts/dev/pap-448/` and are no longer shipped in the tree.

Source pin `185d42dd58f43c9096220554b1df6584898d2e0f` on pa-platform.
Sinh’s 17 December 2026 amendment keeps Pi authorization in PA. Shared
PAPC loading and new Claude Code and Codex enforcement belong to PAPC-138.
PAP-378 covers Pi 1.7.0 and matching companions. PAP-417 distinguishes
startup timeout from proven mismatch. No external version is qualified here.

## Launch and recovery at the pin

* **Tracked** — `packages/pi-pa/src/run.ts` already resolves `PA_PPA_PI_BIN`
  or `pi`. It supplies explicit skills and track-extension, which records
  the transcript pointer and checks tool calls even with `PA_RUN_UTILITIES=0`.
  The optional session-utilities-extension controls data tools, context and
  editors separately. Tracked launch success cannot qualify managed resume.
* **Installed managed** — `deploy.ts`, `selected-pi-launch.ts` and
  `runtime/selected-pi-host.mjs` bind the sibling selection, environment,
  parent, Node, package root and patched exports. A future managed launch
  must verify an independently installed Nix pi-custom and its companions
  before starting work. Reject missing, mutable, substituted or unsupported
  inputs without falling back to ambient Pi. Setup and diagnostics should
  identify the failing prerequisite and how to restore a verified installation.
* **Recovery** — `selected-pi-resume.ts` checks the private mode-0600
  `pi-selected-host.json` before allocation and again at the adapter.
  It matches deployment, session, entry, Node, package root and addon, and
  rejects transitions between ordinary and selected hosts. Preserve those
  records and retain the original PA and host store paths across upgrades.
  If unavailable, stop and restore the original generation and dependencies,
  then repeat admission. Never rewrite the binding or replay uncertain work.

`packages/pa-core/src/tracked-tool-safety.ts` evaluates declared shell, path
and patch operands, including moves. Count a permitted backend effect once
and a denied effect zero times. Do not infer coverage of opaque tools or
later stdin. Preserve audit and reconcile interrupted children before retry.

## Packaging and import ledger

* `flake.nix` 26–63, 102–137, 218–254, 307–313 and 351–390 select
  `nix/selected-pi-{host,production-payload,qualification}.nix`, vendor editors,
  copy dist and modules, pin siblings and install the private host and Pi
  SQLite binding. Host assertions pin Pi 1.6.0 and Node 24.22.2. Keep PA
  registry SQLite independent. Codex plugin, hooks and provider plus Claude
  bridge are also shipped. Lines 444–452 alias default, pa-platform, ppa and
  ppa-selected-pi. Both flake checks and `scripts/nix-store-output-smoke.sh`
  currently require old payload behavior. Replace both gates at cutover.
* `git grep -l @earendil-works/pi-coding-agent 185d42d` gives 31 paths,
  22 in pi-pa/src including nine tests and one declaration. Expand the
  search to `@earendil-works/pi-` for UI and AI dependencies. The three
  PAP-282/298/303 docs are historical. Test imports and installed harnesses
  under scripts exercise boundaries, while patch-selected-pi.py changes the
  shipped host. pi-pa/package.json wildcard peers and 0.84.4 development
  pins feed pnpm-lock.yaml. Neither establishes runtime compatibility.
* Under `packages/pi-pa/src`, native-execution-tools and pi-extension/advisory
  use coding-agent tool factories, local-source-tools uses native definitions
  and local operations, git-context-state reads the config directory constant,
  question uses truncation helpers. agent-context-ui, context-ui, git-context-ui,
  question and todo use pi-tui. Todo also uses pi-ai StringEnum. Verify these
  runtime bindings against the external SDK while retaining PA policy.
  Type-only references include passive-extension, bound-local-read,
  bundled-editors, context-overlay-layout and vendor-factories.d.ts.
* `packages/pi-pa/scripts/bundle-extension-sources.mjs` externalizes pi-ai,
  pi-agent-core, pi-coding-agent and pi-tui for editor bundles. Require a
  verified resolver and locked external dependencies before moving these.
  `pi-pa/src/setup.ts` manages profile package registrations and
  `pa-core/src/cli/commands/skills-sync.ts` manages links. Preserve old
  links and detect duplicates before factories. Never install at launch.

## Comparing observations

Use `scripts/dev/pap-448/events.mjs` in a test observer. Give each logical
operation a stable ID shared by all handlers. Record factory, activation,
callback, pointer, snapshot, denial and backend effect separately. Compare
the full expected list after settlement, including zeroes for forbidden
effects. Keep session A on its original generation through two reloads
while B changes. Check shutdown for stale callbacks. This helper observes
only events supplied by a harness. It provides no native instrumentation.

For example, `scripts/dev/pi-read-publication-runtime.test.mjs` expects
three native registrations across initial load, trust preload and reload.
Use one operation per load and expect one supplied factory and zero excluded
factories each time. A total of three could hide a duplicate and a missed
load. The event tests model counts synthetically. They do not run that loader.

## Interface prerequisites and remaining qualification

`scripts/dev/pap-448/pi-host.mjs` compares the three v1 declarations
added by `scripts/dev/patch-selected-pi.py` against the selected host contract.
A missing or incorrect declaration fails the prerequisite. Even a complete
set can be imitated. Require these behavioral checks on each proposed host.

| Declaration | Required observation |
| --- | --- |
| `PA_EXTENSION_PATH_FILTER_VERSION` | Filter duplicate native realpaths before factory execution, including aliases, trust preload and reload. Retain unrelated user commands and skills. |
| `PA_READ_PUBLICATION_VERSION` | Recheck authority at the final public sink. Revoke after tool completion and cancel in sequential and parallel loops. Check output, model continuation and persisted history for leakage using the publication runtime tests. |
| `PA_WORKSPACE_PRIVATE_STREAM_VERSION` | Prove private delivery to the intended workspace consumer with a disposable canary. Check follow-up, transcript, logs and export for absence using `scripts/dev/selected-pi-host.test.mjs`. |

At fixed PA, test interactive and headless startup, extension registration,
authorization and registry settlement before and after upgrading Pi alone.
Exercise real SQLite reads and writes with each process’s matching Node ABI.
Keep session A on the original host while B starts on the upgrade. Exercise
resume, missing originals, refusal and rollback. Measure startup separately
from build time and verify a slow host and a known mismatch independently.
Repeat the V1 measurements with comparable cache conditions and inspect
both derivation inputs and runtime closure for private Pi remnants. Shared
dependencies prevent inferring savings by subtraction.

## Local evidence on the pin

Historical evidence from d-f54a85, `reports/builder-session.html` revision 4.
V1 on x86_64 Linux with Nix 2.35.6. After a sandbox cache lock refusal,
`time nix build .#default --no-link --print-out-paths` built three derivations
with existing inputs in 294.185 seconds. Store hard-link warnings occurred.
No matched candidate or cold-cache comparison exists.

* Output `/nix/store/zcb5ja0qakqisg11n3kx5nb4c521lwcj-pa-platform-0.1.251`.
  `nix path-info -rS` showed 227 paths, 1,694,909,808 bytes including the
  selected Pi closure (494,024,232 bytes, potentially shared dependencies).
  `find` counted 21,053 regular files including selected-pi/host.mjs and
  native-addons/{node-22,pi-node-24}/better_sqlite3.node. Binaries include
  pa, ppa, cpa, cxpa, treehouse, pa-codex-hook, pa-codex-statusline and
  pa-run-model-candidates.
* All four `nix path-info --derivation` queries returned
  `/nix/store/mnyp8q9k6clq2alym4sryahmw9k7hv5g-pa-platform-0.1.251.drv`
  despite busy evaluation cache warnings. `nix-store -qR` returned 4,600
  paths including Pi npm deps, patch, host module and selected Pi derivation.

### Earlier mixed probes

Focused probes used Node 22.23.2 and
`node scripts/dev/isolated-test-env.mjs -- node --import tsx --test --test-concurrency=1 <files>`.
Paths below are under each package's src/__tests__ unless specified.
The tsx CLI first failed on sandbox IPC. With IPC available, workspace
imports failed on missing Core dist files and absent Codex Core resolution.
For the final probes an in-memory Node import hook via NODE_OPTIONS resolved
only @pa-platform/pa-core and its subpaths from the output above using
share/pa-platform/packages/codex-pa/dist/run.js as parent URL. This avoided
changing package trees. Results apply to that mixed source and build setup.

| Probe | Historical observation |
| --- | --- |
| V2 Core tracked-tool-safety | 5/5 including allowed worktree listing and denied deletion classification. |
| V5 Pi run and event tests | 16/16 including two synthetic observer tests. |
| V6 Claude Code and Codex run | Claude Code 12/12 after passing resolution to children. Codex 4/5. Line 107 failed on task lock stderr. The child environment dropped the resolver. The stderr cause was unconfirmed. |
| V9 Core task-snapshot, Claude tasks and Codex statusline | 31/31 including partial and computed timing, cancellation and stale response handling. |
| V7 Core tracked-run | 6/6 including headless supervision and recovery fixtures. |

### Prepared workspace

Manager d-79d8ac recorded 75/75 after offline dependency repair and a
Core build in the current `reports/builder-manager-session.html` and ticket
comments c-20261217004821683 and c-20261217012145663. This supersedes the
mixed launch results for local regression purposes only. Installed launch,
external host behavior, candidate closure and rollback remain separate checks.
