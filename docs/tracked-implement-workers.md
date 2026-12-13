# Tracked Implement workers (PAP-432 candidate)

`delegate` is still a preview: it prints a command and starts nothing. The separate Manager interface is `ppa worker` for Pi and `cpa worker` for Claude Code. **Live start is not enabled on either adapter.** Testing a process fixture is not qualification of an installed client. There is no environment or request flag to enable one or switch runtimes.

## Manager interface

- `worker start --stdin` requests a single background Implement for the exact assignment, on a **qualified** adapter. Only an independently verified running tracked `builder/manager` for its assigned project and ticket can request it. The Manager does not attach to the worker's terminal.
- `worker observe --stdin` reads the same assignment with no dispatch. Use the original assignment after a lost reply. A different phase, ticket version, request or checkout is not a retry. Missing evidence is uncertainty, not permission for another launch.
- Input is one JSON object on standard input (32 KiB maximum). String fields: `request`, `project`, `ticket`, `ticketVersion` (the ticket inspection version), `phase`, `checkout` (absolute physical checkout root), `branch`, `startSha` (full commit), `objective`. Array-of-string fields: `allowedPaths` (exact relative paths), `requiredChecks`, `dependencies`. A ready assignment comes from the Manager under the applicable project policy; the input does not grant permission or supply a shell command or runtime binary.
- Output on successful inspection is JSON. Preserve the `parent`, `request`, `phase` and `child` together. `prepared` means reserved but not dispatched; `started` means a matching tracked process was observed; `uncertain` means the owner cannot verify what happened. Neither observation nor replay allocates a replacement child. An unqualified start is a diagnostic on stderr, not a preview or a fallback.

## Questions and returns

A worker runs with its own tracked session, role, model selection and ordinary runtime safety configuration, no interactive terminal. Its final bounded structured response can be a question (`waiting-for-input`) or an assignment handback (`returned`). A question is delivered to the Manager; **this version does not resume the exited client or automatically answer it**. Nonzero exit is reported as failed. A zero exit without an attributable structured response is not a handback.

The Manager gets the reported base/end commits, checks, residual work and optional report reference, alongside Git observations made at inspection time. `changedPaths` is the net diff from the **assigned start** to the **reported end**, not a list of everything the worker ever touched. `outsideAssignment` identifies paths outside the planned set. `observedHead` can differ from `endSha`; missing or stale checks remain visible. An unavailable observation is `null`, not evidence of a clean tree or an empty diff. Results are worker-reported, not an independent rerun of the tests.

These discrepancies **do not reject the handback**. The Manager decides whether to investigate, request further work or proceed. A fresh assignment on the same target still needs a verified end of the prior worker, a correlated return, a clean starting target, accepted project policy and the other startup checks. Nothing automatically launches a successor, resets the checkout, merges, starts Review, or releases a managed lease.

## Developer verification

`corepack pnpm test:tracked-worker` builds the candidate and tests the detached supervisor and each ordinary adapter using local stand-in clients. For paired fixture coverage, after building, run the isolated test with `WORKER_TEST_PAPC_REPO` and a full `WORKER_TEST_PAPC_REV` supplied to the test process. The test copies Builder configuration and workflow documents from those Git objects into disposable state. It does not edit the configuration repo or contact a model provider. Real-client qualification needs a separate authorized fixture ticket/checkout, runtime and credential scope; human UAT is separate.
