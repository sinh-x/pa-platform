import {
  INTERACTIONS_VERSION, INTERACTION_DISPOSITIONS, INTERACTION_EFFECTS,
  type InteractionDescriptor, type InteractionDisposition, type InteractionEffect,
} from "./contract.js";

/** This source-owned map describes intended coverage. It is NOT an executable dispatch table.
 * Bindings/schemas remain null until separately implemented and adapter-registered. In particular,
 * targetDisposition=native-supported is not a claim about this process's installed tools. */
export interface CatalogueEntry extends InteractionDescriptor { readonly replacementId: string | null }
type Route = "native" | "owner" | "operator" | "unsupported";
const core = "packages/pa-core/src/cli/commands/";
const pi = "packages/pi-pa/src/";
const disposition: Record<Route, InteractionDisposition> = {
  native: "native-supported", owner: "native-supported", operator: "operator-only", unsupported: "intentionally-unsupported",
};
const reasons: Record<Route, string> = {
  native: "A scoped typed port is required; source inventory alone does not establish an installed native binding.",
  owner: "Only the existing finite effect owner may perform this operation; discovery grants no authority.",
  operator: "This operation retains its existing operator boundary, including preview variants; no agent execution is granted.",
  unsupported: "The selected CLI rejects this form; do not emulate it or infer replacement authority.",
};
function entry(id: string, forms: readonly string[], effect: InteractionEffect, route: Route, source: string, owner: string,
  options: { aliases?: readonly string[]; reason?: string; replacementId?: string } = {}): CatalogueEntry {
  return Object.freeze({
    operationId: id, version: INTERACTIONS_VERSION, family: id.split(".")[0]!,
    cliForms: Object.freeze([...forms]), nativeForms: Object.freeze([]), channels: Object.freeze(["cli"] as const),
    aliases: Object.freeze([...(options.aliases ?? [])]),
    sourceHandler: source, effectClass: effect,
    targetDisposition: options.replacementId ? "deprecated" : disposition[route],
    owner, reason: options.reason ?? reasons[route],
    supportedNextStep: options.replacementId ? `Inspect ${options.replacementId}; its existing admission still applies.`
      : route === "operator" ? `Ask the ${owner} operator to inspect the request; do not execute it through a generic agent port.`
        : route === "unsupported" ? `Consult ${owner} for the supported replacement; do not retry the rejected form.`
          : `Inspect the ${owner} capability in the current session; execute only through its supported, independently admitted interface.`,
    requiredContext: Object.freeze(["authenticated caller", "existing role and resource visibility", route === "owner" ? "finite existing-owner admission" : "no authority from discovery"]),
    // Routing intent is not an authenticated finite service binding.
    nativeBinding: null, delegationBinding: null,
    requestSchemaRef: null, resultSchemaRef: null, replacementId: options.replacementId ?? null,
  });
}
function family(name: string, owner: string, rows: readonly (readonly [string, readonly string[], InteractionEffect, Route, { aliases?: readonly string[]; reason?: string; replacementId?: string }?])[]): CatalogueEntry[] {
  return rows.map(([id, forms, effect, route, options]) => entry(`${name}.${id}`, forms, effect, route, `${core}${name}.ts`, owner, options));
}

function nativeEntry(id: string, tool: string, action: string, effect: InteractionEffect, source: string, owner: string, reason?: string): CatalogueEntry {
  return Object.freeze({ ...entry(id, [], effect, "owner", source, owner, reason ? { reason } : {}),
    nativeForms: Object.freeze([action ? `${tool}:${action}` : tool]), channels: Object.freeze(["native"] as const),
  });
}

export const interactionCatalogue: readonly CatalogueEntry[] = Object.freeze([
  entry("global.help", ["help", "--help", "-h", "<no command>"], "read", "native", "packages/pa-core/src/cli/core-command.ts", "CLI metadata"),
  entry("global.version", ["--version", "-V"], "read", "native", `${pi}cli.ts`, "PPA package identity", { reason: "PPA global version is package metadata, not installed provenance; template --version selects a resource revision." }),
  entry("sessions.list", ["sessions", "sessions --all", "sessions --json", "sessions --deployment", "sessions --ticket", "sessions --repo", "sessions --help"], "read", "native", `${pi}session-cli.ts`, "local Pi session inventory", { reason: "PPA-only fresh bounded local Linux registry/process/HerdR observation. The plain-text view can display HerdR-reported labels, focus and activity without claiming a deployment match. Only existing launch/process evidence establishes a verified process; --json retains the original process inventory. No activity inference, lifecycle reconciliation, session control or native port. Partial coverage and candidate diagnostics remain explicit. Source discovery is not installed availability or admission." }),
  entry("sessions.dashboard-help", ["sessions dashboard --help", "sessions dashboard -h"], "read", "native", `${pi}session-dashboard-cli.ts`, "local session dashboard help", { reason: "PPA-only help does not listen or collect. No native dashboard binding or installed availability follows from discovery." }),
  entry("sessions.dashboard", ["sessions dashboard --port"], "resource", "operator", `${pi}session-dashboard-cli.ts`, "local session dashboard", { reason: "Explicitly starts a dedicated foreground 127.0.0.1 listener; inventory reads are not a listener grant. Local OS processes are trusted, with no separate user authentication. Browser Host/origin/custom-header checks are not local-user isolation. No browser launch, session control, lifecycle reconciliation, registry writes or general Agent API exposure. Bounded project views can display sensitive data, including recorded-objective previews, ticket prose and committed diffs. Do not proxy, forward or share the dashboard. Branch Details is a guarded GET for exact registered local refs and bounded committed patches; it cannot fetch, edit files, or change a checkout or lease. Only the separate Worktrees status POST may reconcile existing Treehouse pool metadata. Both v1 JSON routes and the inventory CLI are unchanged. No ticket or session writes, argv or unbounded objective export. No native start binding is provided." }),
  ...family("status", "deployment status", [
    ["list", ["status", "status --running", "status --today", "status --team", "status --recent"], "read", "native"],
    ["detail", ["status <deployment>"], "read", "native"],
    ["activity", ["status --activity", "status --activity --verbose"], "read", "native"],
    ["report", ["status --report"], "read", "native"],
    ["artifacts", ["status --artifacts"], "read", "native"],
    ["wait", ["status --wait"], "write", "owner", { reason: "Waiting may reconcile lifecycle records or terminate processes. Do not call this wrapper from a read-only native port." }],
  ]),
  ...family("deploy", "deployment launcher", [
    ["modes", ["deploy --list-modes"], "read", "native"],
    ["manager", ["deploy builder --mode manager"], "launch", "operator", { reason: "Selected foreground Pi binds one registered canonical develop and exact ticket to an operator session. This grants only coordination; same-session writer admission needs the native approved pair, attributed checkout and shared ticket capacity. Background, generic resume, force and direct API launch are not admitted. Neither configuration labels nor source discovery grant a binding or qualify an installed pair." }],
    ["validate", ["deploy --validate"], "read", "native"],
    ["preview", ["deploy --dry-run"], "write", "owner", { reason: "Source dry-runs remain static inspection and may produce private launch artifacts; they are not pure reads, execution admission or adoption. The reviewed core CLI and Pi launchers skip the other interim isolation rejection only for source dry-run planning. Unqualified builder/organizer selection blocks even a source dry-run, before allocation. Actual Pi adapters still reject protected execution even with mode dry-run; that adapter mode is not a nonexecuting inspection contract or bypass." }],
    ["launch", ["deploy <team>", "deploy --background"], "launch", "owner", { reason: "Protected execution is not started. The reviewed core deploy CLI, Pi launchers, actual adapters, raw background runners and Agent API session ingress use an interim static fail-closed checker (REPOSITORY_ISOLATION_UNAVAILABLE) for public Analyst outside the bounded ordinary foreground Pi analyst/analyze route, legacy requirements/analyze and the existing v3 pa-readonly-document/v1 profile under any public name. There is no usable confined executor or scope-grant override; read-only admission, prompts and approval are not confinement. The shared isolation owner checks all v1/v2/v3 capability bindings, immutable plan identity, plan.environment, original environments and their merged overlays; a writer label cannot erase protected evidence. Pi spawn accepts only an adapter-issued single-use fresh session ID; a caller-supplied existing token is not a fresh launch. This source reservation is not installed session-store race qualification. Raw Pi runners, including the executable entrypoint, check inside their lifecycle before consuming configuration, runtime spawn or custody transfer, retaining rejected configurations and existing claims rather than emitting terminal registry reconciliation. Historical analyst/analyze v2 bindings remain selection contracts only. Explicit v3 pa-readonly-document/v1 execution is blocked, not working execution or adoption; missing mode/default cannot fall through to a generic writer route. Ask the runtime owner to supply and qualify the executor before retrying the original request under current admission. PAP-347 admits only resolved profile-free interactive analyst/analyze through foreground Pi/PPA CLI or direct Pi launcher, with optional ticket; force, background, API, ticket-worktree and legacy/protected routes are not newly admitted. The actual Pi adapter also requires ordinary immutable plan classification and matching original/overlay identities. Its primer prohibits repository/product/config/test and source/Git writes, commits, implementation launches and role switching. Instructions can fail: no sandbox or technical write-prevention guarantee is supplied, and PAP-338 remains unfinished. Profile-free interactive modes outside these protected selections retain ordinary instruction-driven startup without native workflow, branch or approval admission; supplied tickets remain correlation data and selected PAPC instructions own delivery policy. Sensitive-command/data safeguards, canonical identity, runtime validation and retained checkout custody still apply, without promising exclusive session access. These sessions gain no native document or builder tools. The build-selected Pi host adds no caller-controlled host selector, reader root or read grant. Launcher-owned bounded prompt references preserve existing effects and gates. Independently authenticated ticket administration grants no workflow, source/Git, branch or approval authority; no retained-session upgrade follows. Unqualified builder/organizer startup is denied before checkout, capacity or worker dispatch; the internal Organizer fixture ports are not launch bindings. Direct Builder retains its existing admission. Reviewed source-path coverage is not universal route qualification or installed availability." }],
    ["resume", ["deploy --resume"], "launch", "owner", { reason: "Resume retains its launch effect and original intent, but the reviewed core deploy CLI, Pi launchers and actual adapters reject protected retained execution through the interim static isolation checker. Native prior team/mode, all parsed v1/v2/v3 capability bindings and retained protocol notes remain restrictive: public Analyst protected history, legacy requirements/analyze and existing v3 pa-readonly-document/v1 cannot be reclassified as rogue-one or another unprotected selection. queryReadonlyIsolationLineage inspects raw current/start/event rows and every resumed ancestor in one read transaction, rejecting missing, conflicting, cyclic or malformed evidence rather than trusting display projections. Any retained requirements-document-* or readonly-document-policy/* note refuses downgrade even with a writer label or missing binding. Retained organizer/* and organizer-review/* notes likewise refuse a generic writer resume. Missing, unreadable or malformed native prior evidence fails closed; existing-files-only registry reads do not initialize a database or allocate missing WAL/SHM sidecars. Direct adapter resume requires the native prior deployment ID, not just a session token; private runtime-specific session-owner.ts readers share safe existing-file I/O and bind the exact recorded token and runtime to that native ID. The Agent API rejects execution without runtime probes, process spawn, or session registration. Eligible PPA fresh and resume paths retain existing admission using native prior evidence for resume. Protected continuation is blocked, not working execution or adoption; there is no usable confined executor or scope-grant override. PAP-347 additionally admits matching ordinary foreground Pi analyst/analyze continuation only after queryReadonlyOrdinaryResume proves the entire ordinary raw lineage, Pi/PPA identity and no retained binding, note or custody. The actual adapter rechecks roots, ticket and recorded native token; no ordinary plan/context means no exception. Ordinary interactive continuation still requires the same team, mode, runtime, ticket and physical roots and an entirely unprotected original lineage verified from raw retained rows; it cannot reclassify a retained document, builder, review or checkout-bound session. Selected-host compatibility is checked before allocation; private session/build evidence cannot silently upgrade or downgrade retained sessions. Preserve the original deployment, ticket and partial results; retry only after the runtime owner qualifies the executor and current topology/custody are rechecked. Rejection does not upgrade, terminate or reconcile existing sessions and grants no artifact permission or recovery. This is reviewed source-path coverage, not universal route qualification or installed availability." }],
    ["ticket-worktree", ["deploy --ticket-worktree"], "resource", "owner", { reason: "Selection stays read-only and grants no return or builder authority. Only normal foreground Pi CLI exit can offer a separate authenticated operator choice. Default keep; fresh consent, durable ticket evidence, exact clean integrated checkout identity, and existing PA admission fences precede one non-force conditional Treehouse return. No standalone command or native tool accepts consent. PA fences managed runs, not manual checkout users." }],
    ["force", ["deploy --force"], "resource", "operator"],
    ["rogue-one", ["deploy rogue-one"], "launch", "operator", { reason: "The existing operator-only launch boundary remains. Foreground PPA CLI uses selected PAPC interactive mode/pair/objective/guides/agents/skills while preserving exact native Rogue-One admission; it does not add ordinary vacancy, Git-status, lease, workflow or final-review admission. Native versioned configuration capture and immutable start binding preserve original resources and effective overrides on resume; unverified legacy, conflicting/tampered/incomplete evidence and unresolved dependency closure reject without live-PAPC fallback. Background, Agent API deployment and WebSocket Rogue-One execution are explicitly unsupported until their retained-resource consumers qualify; operator API authentication still precedes rejection. Configured content adds no commands, aliases, native bindings, runtime permissions or approval authority. Selecting rogue-one cannot reclassify a protected retained resume: the reviewed core CLI, Pi launchers, actual adapters and raw runners still check raw native ancestry, bindings and retained protocol notes and fail closed when isolation is unavailable or that evidence cannot be read. This is not a confined executor, scope-grant override or recovery grant. Source checks are not installed availability or human UAT." }],
    ["model", ["deploy --model"], "launch", "owner"],
    ["team-model", ["deploy --team-model"], "launch", "owner", { replacementId: "deploy.model" }],
    ["agent-model", ["deploy --agent-model"], "launch", "unsupported"],
    ["removed-interactive", ["deploy --interactive", "deploy --direct"], "launch", "unsupported"],
    ["evaluate", ["deploy --evaluate-deployment"], "launch", "owner"],
  ]),
  ...family("evaluate", "evaluator lifecycle", [
    ["launch", ["evaluate <deployment>", "evaluate --evaluate-deployment", "evaluate --background"], "launch", "owner"],
    ["preview", ["evaluate --dry-run"], "write", "owner"],
    ["record", ["evaluate --record", "evaluate --record --report-path", "evaluate --record --overall", ...["productivity", "quality", "efficiency", "insight", "human-agency", "evidence-grounding", "instruction-compliance", "user-fit", "risk-handling", "outcome-integrity"].map(metric => `evaluate --record --${metric}`)], "write", "owner"],
    ["model", ["evaluate --model"], "launch", "owner"],
    ["team-model", ["evaluate --team-model"], "launch", "owner", { replacementId: "evaluate.model" }],
    ["agent-model", ["evaluate --agent-model"], "launch", "unsupported"],
  ]),
  ...family("serve", "Agent API server", [
    ["status", ["serve status", "serve status --host", "serve status --port"], "write", "owner", { aliases: ["serve-status"], reason: "The existing CLI status wrapper removes stale PID state and rejects --local-review. A future native observational reader must use a separate safe read port, never this lifecycle wrapper." }],
    ["start", ["serve", "serve --background", "serve --force", "serve --host", "serve --port", "serve --cors", "serve --local-review"], "resource", "operator"],
    ["stop", ["serve stop", "serve stop --host", "serve stop --port"], "resource", "operator", { aliases: ["stop"] }],
    ["restart", ["serve restart", "serve restart --background", "serve restart --force", "serve restart --host", "serve restart --port", "serve restart --cors", "serve restart --local-review"], "resource", "operator", { aliases: ["restart", "restart --local-review"] }],
  ]).map(row => row.operationId === "serve.start" || row.operationId === "serve.restart" ? Object.freeze({ ...row,
    reason: "Starting or restarting allocates a server resource. Explicit --local-review opts in to POST /api/documents/local-review only on numeric 127.0.0.1 or ::1; background propagation retains that opt-in. The shared v2 journal offers show/request/revoke/decide; decisions are local-unverified, not authenticated human consent. Any admitted local process can read eligible reviews and decide. Native socket ingress rejects browser Origin, forwarding and credentials even with --cors. No CLI/API effect parity; no publication, ref/link, queue or runner authority is added by the listener. Separately, Agent API session start/resume requests are rejected before probe, registration or allocation; no API runtime process is started. These source-only interim boundaries supply no working confined executor, installed availability or universal route qualification.",
    supportedNextStep: "Inspect the supported adapter's serve --help before explicit server-owner opt-in. Preserve original review coordinates; listener allocation does not admit a decision or dependent effect.",
    requiredContext: Object.freeze(["explicit server-owner invocation; no caller authentication at the review endpoint", "numeric loopback bind and direct peer; strict local-review input", "review actions require a persisted v2 subject and verified original immutable selection; no authority from discovery"]),
  }) : row),
  ...family("schedule", "scheduler", [
    ["create", ["schedule <spec>", "schedule daily:<mode>", "schedule signal:collect", "schedule --command"], "resource", "operator"],
    ["preview", ["schedule --dry-run"], "read", "operator"],
  ]),
  entry("timers.remove", ["remove-timer --yes"], "destructive", "operator", `${core}schedule.ts`, "scheduler"),
  entry("timers.remove-preview", ["remove-timer --dry-run"], "read", "operator", `${core}schedule.ts`, "scheduler"),
  ...family("timers", "scheduler metadata", [["list", ["timers", "timers --json"], "read", "native"]]),
  ...family("board", "ticket visibility", [["list", ["board", "board --project", "board --all", "board --include-archived"], "read", "native"]]),
  ...family("branch", "authenticated Git owner", [
    ["validate", ["branch validate"], "read", "native"], ["create", ["branch create"], "resource", "operator"],
  ]),
  ...family("teams", "selected configuration", [["list", ["teams", "teams --all", "teams --json"], "read", "native"], ["detail", ["teams <name>"], "read", "native"]]),
  ...family("repos", "repository registry", [["list", ["repos list", "repos list --json"], "read", "native"]]),
  entry("evidence-workspace.help", ["evidence-workspace --help", "evidence-workspace check --help"], "read", "native", `${pi}evidence-workspace-cli.ts`, "PPA workspace check help", { reason: "PPA-only syntax metadata; does not resolve a workspace, disclose a location or supply a native binding." }),
  entry("evidence-workspace.check", ["evidence-workspace check", "evidence-workspace check --ticket <ID>"], "read", "native", `${pi}evidence-workspace-cli.ts`, "PPA read-only workspace verification", { reason: "PPA-only redacted local/headless verification of the current physical canonical checkout or an exact linked checkout with a matching ticket and live lease. No repository override, path disclosure, navigation, file access grant, artifact routing, lease mutation or native tool binding." }),
  Object.freeze({ ...entry("evidence-workspace.lookup", [], "read", "owner", `${pi}pi-extension/evidence-workspace-tool.ts`, "selected Pi model delivery", {
    reason: "No-argument native lookup in an authenticated current Pi deployment. Committed absolute assignment, physical checkout, live linked lease when applicable, and model-only delivery must all verify. The path is unavailable otherwise. No CLI form, project-local marker, cross-repository selector, file grant, provisioning, or delegation.",
  }), nativeForms: Object.freeze(["pa_evidence_workspace"]), channels: Object.freeze(["native"] as const) }),
  ...family("repository", "repository ownership", [
    ["inspect", ["repository inspect"], "read", "native"], ["quarantine", ["repository quarantine"], "resource", "operator"],
  ]),
  ...family("registry", "deployment registry lifecycle", [
    ["list", ["registry list"], "read", "native"], ["show", ["registry show"], "read", "native"],
    ["search", ["registry search"], "read", "native"], ["analytics", ["registry analytics"], "read", "native"],
    ["complete", ["registry complete", "registry complete --fallback"], "write", "owner"],
    ["update", ["registry update", ...["source", "overall", "productivity", "quality", "efficiency", "insight"].map(metric => `registry update --rating-${metric}`)], "write", "owner"],
    ["associate", ["registry update --ticket --expected-ticket --actor --reason"], "write", "owner"],
    ["amend", ["registry amend"], "write", "owner", { replacementId: "registry.update" }],
    ["clean.preview", ["registry clean", "registry clean --dry-run"], "read", "operator"],
    ["clean.apply", ["registry clean --mark-dead"], "write", "operator"],
    ["sweep.preview", ["registry sweep", "registry sweep --dry-run"], "read", "operator"],
    ["sweep.apply", ["registry sweep --fix"], "write", "operator"],
  ]),
  ...family("ticket", "ticket store and lifecycle", [
    ["list", ["ticket list", "ticket list --all", "ticket list --archived"], "read", "native"],
    ["show", ["ticket show"], "read", "native"], ["check-refs", ["ticket check-refs"], "read", "native"],
    ["create", ["ticket create", "ticket create --project"], "write", "native"],
    ["planning", ["ticket update --title", "ticket update --summary", "ticket update --description", "ticket update --priority", "ticket update --estimate", "ticket update --tags", "ticket update --blocked-by"], "write", "native", { reason: "Native planning must be finite/CAS and incremental; CLI array replacement is not a safe native patch contract." }],
    ["comment", ["ticket comment", "ticket comment --content-file"], "write", "native"],
    ["attach", ["ticket attach"], "write", "native"],
    ["references", ["ticket update --doc-ref", "ticket update --remove-doc-ref"], "write", "native"],
    ["primary", ["ticket update --doc-ref-primary"], "write", "owner"],
    ["lifecycle", ["ticket update --status", "ticket update --assignee", "ticket update --force"], "write", "owner", { reason: "Ordinary scalar PPA edits use the current ticket under its mutex, independent of team/mode or document profile. They are not CAS. Authenticated REST PATCH /api/tickets/:id, and mixed Git or reference edits retain their previous route. Completed history is not a blanket stage restriction; unsettled effects and open subtickets still matter. Hard deletion restrictions remain separate. No approval or execution authority follows." }],
    ["branches", ["ticket update --linked-branch", "ticket update --remove-linked-branch"], "write", "owner"],
    ["commits", ["ticket update --linked-commit", "ticket update --remove-linked-commit"], "write", "owner"],
    ["move", ["ticket move"], "write", "operator"], ["delete", ["ticket delete"], "destructive", "operator"],
    ["delete-force", ["ticket delete --force --yes"], "destructive", "operator"],
    ["archive", ["ticket archive", "ticket update --archive"], "write", "operator"],
    ["unarchive", ["ticket unarchive"], "write", "operator"],
    ["subticket.list", ["ticket subticket list"], "read", "native"],
    ["subticket.create", ["ticket subticket create"], "write", "native"],
    ["subticket.planning", ["ticket subticket update"], "write", "native"],
    ["subticket.lifecycle", ["ticket subticket complete", "ticket subticket update --status"], "write", "owner"],
  ]),
  ...([
    ["inspect", "read", "Reads one exact ticket and complete snapshot version; oversized native replies retain metadata and explicitly omit the body. Inspection is not a reservation or admission for a later write."],
    ["create", "write", "Creates an idea with bounded administrative fields, default task/medium/M/sinh, and a stable original requestId through the existing creation-intent owner. Changed requests conflict; preserve original coordinates after response loss."],
    ["update", "write", "Updates only supplied title/summary/description/priority/estimate/type/assignee/tags/blockedBy/from/to fields under complete-snapshot CAS. Arrays replace their supplied values; no status, refs, primary, Git evidence or full-ticket replacement. Response-loss recovery is inspect-only, not idempotent replay authority."],
    ["set-status", "write", "Uses the existing durable status-intent owner with requestId, expectedVersion and status. Preserve original coordinates after response loss; same-status is a durable no-op, not execution or acceptance."],
    ["comment", "write", "Appends a bounded comment with verified attribution if available, otherwise unknown. Legacy comment(id,author,content) resolves the project from the existing ticket; the label is not an audit identity or permission. Inspect after response loss; comments have no replay intent."],
    ["archive", "write", "Archives a terminal ticket by adding its archive tag to the inspected version."],
    ["unarchive", "write", "Removes only the archive tag from the inspected version."],
    ["move", "write", "Moves the inspected ticket to an exact registered destination project, returning its new ID. Tickets bound to protected workflow or document records cannot move through this route."],
  ] as const).map(([action, effect, detail]) => Object.freeze({
    ...nativeEntry(`ticket.native.${action}`, "pa_ticket", action, effect, `${pi}pi-extension/ticket-tool.ts`, "ticketAdminService / TicketStore; observation via authenticatePiTicketCaller",
      `${detail} Generic native infrastructure supports any exact registered target project independently of team/mode, document selection or launch association. Environment labels alone are not authentication for audit attribution. Missing attribution is not an edit denial. Unsettled ticket effects are checked under the ticket mutex. Existing registration and native execution barriers remain: no overlapping source operation or pending restart, unchanged source snapshot and separate administrative evidence, never a phase-check pass or failure reset. No source/Git, workflow, approval, publication, queue, resource or launch authority follows. Source support is not installed availability.`),
    aliases: Object.freeze(action === "comment" ? ["pa_ticket:comment(id,author,content)"] : []),
    requiredContext: Object.freeze(["actually registered native tool and any host routing constraints", "exact registered target project and matching ticket; target need not be the launch ticket", "data-integrity checks under the shared ticket mutex; supplied versions and request IDs are preconditions, not authority"]),
    supportedNextStep: "Inspect the actually registered pa_ticket schema before use. Preserve original create/status intents; after uncertain update/comment results inspect the same ticket rather than blindly repeating a mutation. Discovery does not register or admit this interface.",
  })),
  ...(["inspect", "set"] as const).map(action => Object.freeze({
    ...entry(`ticket.status.${action}`, [`ticket-status --request {action:${action}}`, ...(action === "inspect" ? ["ticket-status --help"] : [])], action === "inspect" ? "read" : "write", "owner", `${pi}ticket-status.ts`, "ticket status intent/CAS owner", {
      reason: "Local PPA status supports any exact registered target project without a document profile or deployment ownership. It shares the ordinary version and intent owner with pa_ticket. The retained native pa_ticket_status tool keeps selected finite effective-identity admission (requirements/analyze, natively bound analyst/analyze or an explicit read-only profile with ticket.status); its checks remain stricter than generic administration. An existing original intent is not renamed on CLI retry. This source description is not installed availability, source/Git, approval, resource, launch, publication, queue or acceptance authority.",
    }),
    nativeForms: Object.freeze([`pa_ticket_status:${action}`]), channels: Object.freeze(["cli", "native"] as const),
  })),
  ...([
    ["list", "read", "Lists ordinary links and fingerprints without checking artifact bytes."],
    ["resolve", "read", "Checks the exact existing link and safe artifact metadata; not a preflight for new files."],
    ["preflight", "read", "Checks one saved HTML or pinned analysis package for a proposed Add on the same ticket snapshot, even when unlinked. No artifact content, intent, audit or authorization result."],
    ["add", "write", "Adds a missing non-primary ordinary link or reuses an exact compatible link without restamping it. Rechecks scope and file under the ticket owner."],
    ["add-if-missing", "write", "Legacy spelling for original callers; same admission as Add. Preserve the original spelling when reconciling an uncertain effect."],
    ["remove", "write", "Unlinks the exact ordinary reference using its list fingerprint."],
    ["replace", "write", "Replaces the exact ordinary reference using its list fingerprint."],
  ] as const).map(([action, effect, detail]) => {
    const nativeOnly = action === "preflight" || action === "add" || action === "add-if-missing";
    return Object.freeze({
      ...nativeEntry(`ticket.reference.${action}`, "pa_ticket", `document(${action})`, effect,
        "packages/pa-core/src/tickets/ordinary-reference.ts", "ordinaryReferenceService / TicketStore",
        `${detail} No file write, protected publication, approval, execution or acceptance effect.`),
      cliForms: Object.freeze(nativeOnly ? [] : [`ticket document --request {action:${action}}`]),
      channels: Object.freeze(nativeOnly ? ["native"] as const : ["cli", "native"] as const),
      requiredContext: Object.freeze([nativeOnly ? "admitted authenticated foreground Pi native tool and proven own producer custody; no CLI route"
        : "available local PPA or registered Pi tool", "exact registered project and canonical ticket", ...(effect === "write" ? ["inspected ticket version and stable original request ID"] : [])]),
    });
  }),
  ...family("bulletin", "bulletin administration", [
    ["list", ["bulletin list"], "read", "native"], ["create", ["bulletin create"], "write", "operator"], ["resolve", ["bulletin resolve"], "write", "operator"],
  ]),
  // PAP-406 bare Builder Manager operations: caller-checked inside pa-core, same owner for the CLI and the Pi tools.
  ...family("builder", "Builder Manager session operations", [
    ["delegate", ["delegate", "delegate --runtime <pi|claudecode>"], "write", "owner", { reason: "Prints the child Implement launch command and records one activity entry in the calling Manager deployment. Starts nothing; --headless is refused where the runtime profile declares it unsupported." }],
    ["writer-claim", ["builder-writer claim"], "write", "owner", { reason: "Takes the ticket checkout's single-writer lease for the calling running Builder Manager only; contends with Implement admission." }],
    ["writer-release", ["builder-writer release"], "write", "owner", { reason: "Releases only the calling Manager's own writer lease and claim record." }],
    ["writer-status", ["builder-writer status"], "read", "owner", { reason: "Reports the ticket checkout's writer for the calling Builder Manager. Changes nothing." }],
  ]),
  ...family("health", "health snapshots", [
    ["report", ["health", "health <category>", "health --json", "health --primer-summary"], "read", "native"],
    ["history", ["health --history"], "read", "native"], ["save", ["health --save"], "write", "owner"],
  ]),
  ...family("trash", "retention operator", [
    ["list", ["trash list"], "read", "native"], ["show", ["trash show"], "read", "native"],
    ["move", ["trash move", "trash move --yes"], "destructive", "operator"],
    ["restore", ["trash restore", "trash restore --force"], "write", "operator"],
    ["purge", ["trash purge"], "destructive", "operator"], ["purge-preview", ["trash purge --dry-run"], "read", "operator"],
  ]),
  ...family("codectx", "stored code context", [
    ["analyze", ["codectx analyze"], "write", "owner", { aliases: ["codectx refresh"] }],
    ["summary", ["codectx summary"], "read", "native"], ["status", ["codectx status"], "read", "native"],
    ["exists", ["codectx exists"], "read", "native"],
    ["query.exports", ["codectx query exports"], "read", "native"], ["query.file", ["codectx query file"], "read", "native"],
    ["query.function", ["codectx query function"], "read", "native", { aliases: ["codectx query fn"] }],
    ["query.class", ["codectx query class"], "read", "native"],
  ]),
  ...family("semantic", "semantic index", [
    ["query", ["semantic query"], "read", "native"], ["briefing", ["semantic briefing"], "read", "native"],
    ["rebuild", ["semantic rebuild"], "write", "owner", { aliases: ["semantic refresh"] }],
  ]),
  ...family("signal", "private Signal collection", [
    ["collect", ["signal collect", "signal collect --skip-route", "signal collect --conversation-id"], "sensitive", "operator"],
    ["collect.preview", ["signal collect --dry-run"], "sensitive", "operator"],
    ["reprocess", ["signal collect --reprocess"], "sensitive", "operator"],
    ["reprocess.preview", ["signal collect --reprocess --dry-run"], "sensitive", "operator"],
  ]),
  ...family("template", "selected canonical templates", [
    ["list", ["template list"], "read", "native"], ["show", ["template show --version"], "read", "native"],
    ["render", ["template render --version"], "read", "native", { reason: "Renders unsigned drafts only, including a report-bound v2 review bundle where selected. It opens no report and grants no approval, publication or queue authority." }],
    ["validate", ["template validate --version"], "read", "native", { reason: "Checks the exact unsigned candidate against its selected template. A v2 report reference is structural input here, not verified report bytes or approval." }],
  ]),
  ...family("operation", "admitted factual operation executor", [
    ["capabilities", ["operation capabilities"], "read", "native"],
    ["run", ["operation run --command --timeout"], "write", "owner", { reason: "Only the separately admitted executor accepts commands. This catalogue cannot forward commands; document profiles do not acquire an executor." }],
  ]),
  ...family("workflow", "selected workflow journal", [
    ["list", ["workflow list"], "read", "native"], ["show", ["workflow show"], "read", "native"],
    ["validate", ["workflow validate"], "read", "native"], ["preflight", ["workflow preflight"], "read", "native"],
    ["status", ["workflow status"], "read", "native"], ["next", ["workflow next"], "read", "native"],
  ]),
  ...["show", "verify"].map(action => entry(`decision.${action}`, [`decision ${action}`], "read", "native", `${core}workflow.ts`, "native decision")),
  entry("document.describe", ["document describe --format json"], "read", "native", `${pi}document-cli.ts`, "document interface"),
  ...[
    entry("document.review.help", ["document review", "document review --help", "document review serve --help"], "read", "native", `${pi}local-review-cli.ts`, "local review interface metadata", { reason: "Store-free help describes guided sign-content-only review and retained stdin/listener forms. Local confirmation is unauthenticated and local-unverified; help establishes neither installed/default selection nor effect authority." }),
    entry("document.review.stdin", ["document review --request-stdin"], "write", "owner", `${pi}local-review-cli.ts`, "shared local v2 review journal", { reason: "One strict pa-local-review/v1 JSON request on stdin: show reads; request/revoke persist pending requests; decide issues or replays local-unverified outcomes. No authentication, human identity evidence, publication, ref/link, queue or shell effects." }),
    entry("document.review.serve", ["document review serve --port"], "resource", "owner", `${pi}local-review-server.ts`, "explicit dedicated loopback review listener", { reason: "Starting a 127.0.0.1-only listener allocates a server resource and exposes eligible v2 review contents/decisions to other local processes. GET /v1/health is store-free; POST /v1/review uses the shared journal. No authentication/CORS, general agent API or CLI/API effect parity." }),
  ].map(row => Object.freeze({ ...row,
    supportedNextStep: "Inspect ppa document review --help before an explicit local invocation; retain original request coordinates for the selected version. No CLI/API effect parity or authenticated human consent is implied.",
    requiredContext: Object.freeze(["explicit local operator invocation; no caller authentication", ...(row.operationId === "document.review.help" ? ["store-free interface metadata only"] : ["persisted v2 subject and verified original immutable selection for review actions", "original request/revision coordinates; discovery grants no authority"])]),
  })),
  ...([
    ["list", "document review list TICKET", "read", "Lists eligible exact sign-content-only references without choosing a revision; a ticket is not a signing target. No request or decision is persisted."],
    ["show", "document review show REFERENCE", "read", "Reads the exact full content and delivery state without creating a pending request or decision. Unverified delivery is nonactionable; historical decisions are not effect authority."],
    ["sign", "document review REFERENCE", "write", "Requests or reconciles one canonical sign-content-only decision; default Cancel is deliberate, detach leaves pending and a saved decision does not prompt again. No publication, branch/ref/link, queue/status, resource or launch effect is authorized or invoked."],
  ] as const).map(([action, form, effect, reason]) => Object.freeze({
    ...entry(`document.review.${action}`, [form], effect, "owner", `${pi}content-review-cli.ts`, "shared exact content-review journal", { reason }),
    supportedNextStep: "Inspect ppa document review --help; list eligible references, then explicitly select one exact reference. Preserve that reference after reply loss; do not guess a revision or repeat a saved signature.",
    requiredContext: Object.freeze(["explicit local operator invocation; no caller authentication", "native-issued exact content-only reference and original immutable selection; a ticket only discovers references", "complete verified delivery before actionable signing; local-unverified outcome, not authenticated human consent"]),
  })),
  ...([
    ["prepare", "write", ["pa_document:review-prepare"], "Derives full immutable delivery and persists an exact branch-independent reference for an already frozen associated document; it issues no decision."],
    ["list", "read", ["pa_document:review-list", "/pa-review TICKET"], "Lists eligible exact references without choosing latest, persisting a request or guessing a pre-subject target."],
    ["show", "read", ["pa_document:review-show"], "Reads full exact content, delivery verification and canonical decision history; an unverified delivery is not actionable."],
    ["review", "write", ["pa_document:review-sign", "/pa-review REFERENCE"], "Requests or reconciles one shared native foreground decision; default Cancel is deliberate, detach leaves pending and a saved outcome does not prompt again."],
    ["request", "write", [], "Persists or reconciles the single canonical pending request without a foreground prompt; saved decisions are returned unchanged."],
    ["decide", "write", [], "Issues or identically replays a local-unverified content outcome; competing outcomes cannot overwrite the canonical decision."],
  ] as const).map(([action, effect, aliases, detail]) => Object.freeze({
    ...nativeEntry(`document.content-review.${action}`, "pa_handoff", `pa-content-review/v1:${action}`, effect, `${pi}content-review-native.ts`, "shared content-review journal and verified delivery owner",
      `${detail} Purpose is sign-content-only with immutable document.local-review + document.handoff + document.package selection and current native caller checks. Local confirmation is not authenticated human consent. No publication, branch/ref/link, queue/status, resource or launch authority or invocation; retained combined-effect scopes are not converted.`),
    nativeForms: Object.freeze([`pa_handoff:pa-content-review/v1:${action}`, ...aliases]),
  })),
  ...([
    ["authorize", "write", "content-publication-authorize", "Persists separate native finite publication authority for the same exact active content approval; it does not publish or sign content again."],
    ["status", "read", "content-publication-status", "Reads retained separate publication authority, lifecycle fence and original operation state; completed readback is not permission for missing effects."],
    ["publish", "write", "content-publish", "Consumes separate finite publication authority under fresh caller/custody/lifecycle/source/delivery/target/predecessor checks. The existing publisher persists intent before files/structured refs/tracking, verifies complete readback before sole requirements primary, and recovers only the original operation."],
    ["revoke", "write", "content-revoke", "Native lifecycle confirmation fences missing effects while preserving completed effects and decision history; no rollback or new signature."],
    ["supersede", "write", "content-supersede", "Native lifecycle confirmation binds an exact approved same-package successor and fences missing effects while preserving completed effects and history; no implicit retarget or new signature."],
  ] as const).map(([action, effect, alias, detail]) => Object.freeze({
    ...nativeEntry(`document.content-publication.${action}`, "pa_handoff", `pa-content-publication/v1:${action}`, effect, `${pi}content-publication-native.ts`, "separate content-publication authority and existing publication owner",
      `${detail} Separate publication authority is never inferred from signing or discovery. Immutable document.local-review + document.handoff + document.package and current caller admission remain required. No authority/outcome import, branch/link, queue/status, resource or launch grant; retained publication routes are unchanged.`),
    nativeForms: Object.freeze([`pa_handoff:pa-content-publication/v1:${action}`, `pa_document:${alias}`]),
  })),
  Object.freeze({
    ...nativeEntry("ticket.planned-actual", "pa_ticket", "read:plannedActual", "read", `${pi}pi-extension/ticket-tool.ts`, "existing ticket references and immutable report/read projection owners",
      "Existing ticket read/show independently discovers accessible draft/approved Planned references and candidate choices. An explicit reference reads Planned without inventing a candidate; adding a candidate selects its exact comparison. Complete snapshot-bound page continuation preserves selection, issues and evidence summaries without protected-store access. Repository, ticket, reviewed subject/revision/manifest and candidate must match; mismatches remain unmatched, missing/denied/integrity states remain explicit. Labelled narrative and separate evidence classes are not acceptance or permission. No latest selection, report policy/session allocation, attachment write or primary/lifecycle change."),
    nativeForms: Object.freeze(["pa_ticket:read:plannedActual", "pa_ticket:show:plannedActual", "pa_ticket:read:reference", "pa_ticket:show:reference", "pa_ticket:read:reference+candidate", "pa_ticket:show:reference+candidate", "pa_ticket:read:page", "pa_ticket:show:page"]),
  }),
  nativeEntry("resource.selected.read", "read", "selected-resource:<selected path>", "read", `${pi}pi-extension/selected-resource-read.ts`, "existing selected read and immutable mode-resource owner",
    "Uses the existing selected guarded/ordinary read tool only for an exact member of the original authenticated session resource inventory, including already admitted transitive resources. Pinned committed bytes and digest are checked with no mutable checkout fallback, arbitrary path or selection extension. Output remains reference-only, never instruction/tool activation. Retained/unselected sessions gain no selected-resource route; ordinary reads retain their existing guards."),
  entry("auto.policy.read", ["auto policy", "auto policy status", "auto policy status --json", "auto policy --json", "auto policy --help"], "read", "native", `${pi}auto-policy-cli.ts`, "PPA native document policy inspection", { reason: "Existing-only current/last native policy decisions, full scope and unresolved-review IDs. No initialization, material eligibility check, authority grant, provider, selection or launch." }),
  entry("auto.policy.review", ["auto policy adopt", "auto policy revoke", "auto policy withdraw"], "write", "operator", `${pi}auto-policy-cli.ts`, "PPA native document global policy decision owner", { reason: "Exact native unmanaged foreground review, default Cancel. Original permission request/capture/issuance are distinct and durable. Withdrawal is explicit exceptional original-review fencing, not an old approval import. No ticket selection, provider/worker, effect enablement, qualification, installation or activation. Old manual/content/publish/queue/start scopes are unchanged." }),
  entry("auto.shortlist.read", ["auto shortlist --json", "auto shortlist --help", "auto shortlist --view", "auto shortlist --section", "auto shortlist --page"], "read", "native", `${pi}auto-shortlist-cli.ts`, "PPA retained shortlist/report inventory", { reason: "Existing-only inspection of immutable native report/view/source pages and original cycle/choice/item state. No migration, scan, provider, policy, selection or launch occurs; time-current is not material admission." }),
  entry("auto.shortlist.foreground", ["auto shortlist"], "launch", "owner", `${pi}auto-shortlist-cli.ts`, "PPA native shortlist reasoning and human-choice owners", { reason: "Only an authenticated unmanaged terminal and the exact new producer pairing may reserve/register bounded reasoning, publish its unsigned shortlist and record one explicit human choice. No ranking/default/noninteractive input chooses work. The original selected item then needs its actual delegated policy/admission owner; no old start receipt, generic deploy fallback, service install or activation is supplied. Source fixtures are not provider/human qualification." }),
  entry("auto.units", ["auto units", "auto units --json"], "read", "native", `${pi}auto-background.ts`, "PPA auto user-unit description", { reason: "Renders fixed opt-in unit text only. It does not write units, call systemctl, install, activate or approve any ticket." }),
  entry("auto.tick", ["auto tick"], "write", "owner", `${pi}auto-background.ts`, "PPA auto periodic observation and informational notification", { reason: "An explicitly enabled wake may refresh unsigned snapshots, reconcile factual original results and request a desktop notification. It never selects, approves, publishes, queues or launches an agent. Default controls are disabled; it is not a pure reader." }),
  entry("auto.help", ["auto --help"], "read", "native", `${pi}auto-cli.ts`, "PPA auto inspection metadata"),
  entry("auto.list", ["auto list", "auto list --section", "auto list --page"], "read", "native", `${pi}auto-cli.ts`, "PPA auto retained unsigned waitlist", { reason: "Reads only a retained snapshot; no initialization, selection, approval, drafting or worker launch is supported." }),
  entry("auto.status", ["auto status"], "read", "native", `${pi}auto-cli.ts`, "PPA auto observed coordination and native local results", { reason: "Reads retained freshness, active coordination/control/notification IDs and existing native result evidence. It does not initialize, grant work, infer a launch or certify human acceptance." }),
  entry("auto.scan", ["auto scan", "auto --json"], "write", "owner", `${pi}auto-cli.ts`, "PPA auto unsigned coordination snapshot", { reason: "Read-only product observations run in a fixed bounded scanner child, but refresh writes an external coordination snapshot and scanner lock. It is not a pure read, Pi agent launch, human decision, selection or execution grant." }),
  entry("auto.foreground", ["auto"], "launch", "owner", `${pi}auto-foreground.ts`, "PPA auto native human foreground controller", { reason: "Interactive opening preserves the original mode owner: native r003 reasoning/choice/item state resumes only its shortlist owner, never an old manual proposal or repeated choice. Retained manual items can explicitly select one global item, capture one claimed exact native start decision and request one ordinary Pi launch. Retained v1 real drafting stays held; new shortlist source support does not widen that route. Fixture drivers are not grants. Document, ticket, capacity, checkout, source/check and pause owners still admit each effect; retained receipts grant no launch authority. Noninteractive opening only scans; no native tool or imported approval binding is exposed." }),
  ...family("artifact", "owned artifact session", [
    ["render", ["artifact render"], "write", "owner"], ["review.start", ["artifact review start"], "resource", "owner"],
    ["review.status", ["artifact review status"], "read", "owner"], ["review.stop", ["artifact review stop"], "resource", "owner"],
    ["review.feedback", ["artifact review feedback"], "write", "owner"],
  ]),
  ...family("sensitive-policy", "PPA project-sensitive policy foundation", [
    ["help", ["sensitive-policy --help", "sensitive-policy -h"], "read", "native", { reason: "PPA-only source metadata for an inactive policy foundation. No installed availability, native binding or sensitive-file effect is established." }],
    ["status", ["sensitive-policy status <registered-project-key>", "sensitive-policy status <registered-project-key> <original-request-id>"], "read", "native", { reason: "PPA-only existing-state policy inspection and original-request observation. No initialization, foreground confirmation, rule change, file effect or native tool binding." }],
    ["replace", ["sensitive-policy replace <registered-project-key> <expected-version> <request-id> <rules-json>"], "sensitive", "operator", { reason: "PPA-only unmanaged native foreground confirmation of persistent project rules, with expected version and original-request reconciliation. Historical replay reaffirms durability without regrant. The inactive foundation reports effectsEnabled=false; it neither enables file or command access nor changes any existing guard. No model confirmation, prefix, --yes, native tool or installed-qualification claim." }],
  ]),
  ...family("repo-setup", "unmanaged operator credential and catalogue", [
    ["credential.init", ["repo-setup credential init"], "sensitive", "operator"],
    ["credential.rotate", ["repo-setup credential rotate"], "sensitive", "operator"],
    ["credential.reset", ["repo-setup credential reset"], "sensitive", "operator"],
    ["approve", ["repo-setup approve"], "write", "operator"], ["revoke", ["repo-setup revoke"], "write", "operator"],
    ["status", ["repo-setup status"], "read", "operator"],
  ]),
  entry("review.preflight", ["review preflight"], "read", "native", `${pi}review-preflight.ts`, "protected review preflight"),
  entry("pi.status", ["pi status", "pi status --local"], "read", "native", `${pi}cli.ts`, "Pi setup metadata"),
  ...["preflight", "smoke-tools", "teardown-smoke", "setup", "remove"].map(action => entry(`pi.${action}`, [`pi ${action}`], "resource", "operator", `${pi}cli.ts`, "Pi host operator")),
  entry("pi.reconcile-terminal.inspect", ["pi reconcile-terminal"], "read", "native", `${pi}terminal-reconciliation.ts`, "native terminal launch inspection", { reason: "Existing-only exact registered tuple; absent, legacy and attempted-spawn proof remains unknown. No backfill or process-release effects." }),
  entry("pi.reconcile-terminal.apply", ["pi reconcile-terminal --apply"], "write", "owner", `${pi}terminal-reconciliation.ts`, "native foreground terminal no-start reconciliation", { reason: "Shell/model apply refuses. Direct interactive foreground rogue-one Pi identity and exact operator confirmation are required; durable original no-start proof and registry CAS are rechecked. Preserves original outcome/association; no workflow, execution, checkout or lease grant. Spawned/uncertain histories remain blocked on this no-start route." }),
  entry("pi.reconcile-terminal-settlement.inspect", ["pi reconcile-terminal-settlement"], "read", "native", `${pi}terminal-reconciliation.ts`, "native pre-dispatch closure inspection", { reason: "Read-only exact registered tuple and original selected-native closure proof. Legacy, dispatched and interrupted histories can remain unknown; no release is written." }),
  entry("pi.reconcile-terminal-settlement.apply", ["pi reconcile-terminal-settlement --apply"], "write", "owner", `${pi}terminal-reconciliation.ts`, "native foreground terminal gate-closure settlement", { reason: "Shell/model apply refuses. Exact interactive operator confirmation and original closure are rechecked under native ticket and registry custody. No cancellation, legacy administrative retirement, workflow, execution, checkout or lease effect." }),
  entry("pi.builder-manager.status", ["pi builder-manager status", "pi builder-manager status --json"], "read", "native", `${pi}builder-manager-cli.ts`, "native Manager owner", { reason: "Read-only redacted coordination status for one registered repository and ticket; no takeover, phase writer or release is granted." }),
  entry("pi.builder-manager.startup", ["pi builder-manager startup --deployment <d-ID>", "pi builder-manager startup --deployment <d-ID> --json"], "read", "native", `${pi}builder-manager-cli.ts`, "selected Pi original startup observation", { reason: "Original-attempt, redacted foreground Manager, Implement or Rogue-One startup evidence, even without model tools. Protected worker starts are not foreground Implement observations. Missing observations are not an empty registry or admission denial. No phase, takeover or restart." }),
  ...(["status", "checkout", "assignment", "read", "read-checks", "read-handback", "attempt"] as const).map(action => nativeEntry(`manager.native.${action}`, "pa_builder_manager", action, "read", `${pi}pi-extension/builder-manager.ts`, "selected Manager and phase owners")),
  nativeEntry("manager.native.bulletin", "pa_bulletin", "list", "read", `${pi}builder-manager-ordinary.ts`, "strict active bulletin observation", "An unreadable store is not a clear result. Phase effects remain gated independently of the list output."),
  ...(["ticket", "documents", "source-read"] as const).map(action => nativeEntry(`manager.native.${action}`, "pa_builder_manager", action, "read", `${pi}pi-extension/builder-manager.ts`, "selected Manager ordinary reader", "Exact associated ticket/approved document selection or bounded screened canonical text; no writer, publication or phase admission.")),
  ...(["report-read", "report-create", "report-edit"] as const).map(action => nativeEntry(`manager.native.${action}`, "pa_builder_manager", action, action === "report-read" ? "read" : "write", `${pi}builder-manager-report.ts`, "own Manager deployment report owner", "Only the original private deployment's single report. No attachment, protected handback or phase custody; verify uncertain results at the original file.")),
  ...(["write", "commit", "handback", "reconcile"] as const).map(action => nativeEntry(`manager.native.${action}`, "pa_builder_manager", action, "write", `${pi}pi-extension/builder-manager.ts`, "selected Manager and phase owners", "An exact retained phase or checked original attempt is required. Discovery is not a writer, repeat execution, review or merge grant.")),
  ...([ ["shell", "bash", "launch", "builder-manager-shell.ts"], ["read", "read", "read", "pi-extension/builder-manager.ts"],
    ["write", "write", "write", "builder-manager-report.ts"], ["edit", "edit", "write", "builder-manager-report.ts"] ] as const).map(([action, tool, effect, handler]) => Object.freeze({
      ...nativeEntry(`manager.ordinary.${action}`, tool, "", effect, `${pi}${handler}`, "historical scoped Manager tool", "Historical restricted variant. Foreground Manager now uses the ordinary Pi profile; this scoped alias is not separately launched and must not be inferred from a shared tool name."),
      targetDisposition: "intentionally-unsupported" as const, supportedNextStep: "Inspect the active profile; use the native Manager owner for protected phase work.",
    })),
  nativeEntry("manager.native.reserve-direct", "pa_builder_manager", "reserve-direct", "resource", `${pi}pi-extension/builder-manager.ts`, "shared ticket capacity owner"),
  nativeEntry("manager.native.delegate", "pa_builder_manager", "delegate", "launch", `${pi}pi-extension/builder-manager.ts`, "Manager background dispatch owner", "A qualified foreground Manager may start one approved phase in a supervised background Builder. The original request and single writer slot remain retained; repeated requests read progress, not spawn. No merge or acceptance is inferred."),
  nativeEntry("manager.native.check", "pa_builder_manager", "check", "launch", `${pi}pi-extension/builder-manager.ts`, "native approved check runner", "Starts only the original approved isolated check batch, not another Manager or Implement deployment."),
  entry("pi.inspect-recovery", ["pi inspect-recovery"], "read", "native", `${pi}ticket-recovery.ts`, "read-only retained ticket execution diagnosis", { reason: "Canonical-root inspection retains the exact original project, ticket and deployment. PAP-391 adds bounded running Pi identity observations, not a settlement route; an absent or mismatched process does not release custody." }),
  entry("pi.ticket-worktree.inspect", ["pi ticket-worktree inspect"], "read", "native", `${pi}ticket-worktree-recovery.ts`, "read-only existing checkout and linked-HEAD diagnosis"),
  entry("pi.ticket-worktree.refresh-head", ["pi ticket-worktree refresh-head --expected-observation"], "write", "operator", `${pi}ticket-worktree-recovery.ts`, "existing ticket linked-HEAD and audit owner", { reason: "Metadata-only conditional HEAD refresh; does not settle execution claims, return leases or launch work. No native tool binding is added." }),
  entry("pi.reconcile-child.inspect", ["pi reconcile-child"], "read", "native", `${pi}child-reconciliation.ts`, "native child reconciliation"),
  entry("pi.reconcile-child.apply", ["pi reconcile-child --apply"], "write", "owner", `${pi}child-reconciliation.ts`, "native foreground child reconciliation"),
  // Policy selection changes eligibility, not the finite operations/effect owners.
  // These source descriptions do not prove a selected/live policy binding.
  nativeEntry("ticket.intake.capabilities", "pa_ticket_intake", "capabilities", "read", `${pi}pi-extension/ticket-intake-tool.ts`, "native v4 or explicitly policy-selected ticket.intake interface metadata"),
  ...["inspect", "reuse"].map(action => nativeEntry(`ticket.intake.${action}`, "pa_ticket_intake", action, "read", `${pi}pi-extension/ticket-intake-tool.ts`, "native v4 or explicitly policy-selected ticket.intake read-only exact-ticket selection")),
  nativeEntry("ticket.intake.create", "pa_ticket_intake", "create", "write", `${pi}pi-extension/ticket-intake-tool.ts`, "native v4 or explicitly policy-selected ticket.intake and unchanged creation-intent owner"),
  nativeEntry("ticket.intake.patch-planning", "pa_ticket_intake", "patch-planning", "write", `${pi}pi-extension/ticket-intake-tool.ts`, "native v4 or explicitly policy-selected ticket.intake scalar planning, caller-bound CAS, no other current/historical deployment association"),
  ...["capabilities", "list", "resolve"].map(action => nativeEntry(`ticket.report.${action}`, "pa_ticket_report", action, "read", `${pi}pi-extension/ticket-report-tool.ts`,
    "native ticket report owner",
    "Available through an authenticated ordinary foreground Pi session or a document session that selects ticket.report-read. List and resolve are limited to the caller’s deployment and current same-project ticket; they return guarded metadata, not report content. Ordinary registration excludes background and Rogue-One. Discovery does not prove availability.")),
  nativeEntry("ticket.report.add-if-missing", "pa_ticket_report", "add-if-missing", "write", `${pi}pi-extension/ticket-report-tool.ts`,
    "native ticket report owner",
    "An authenticated ordinary foreground Pi session can add only its own non-primary report reference to its current same-project ticket. Document sessions still require ticket.report-add and ticket.report-read; the restricted document profile cannot add. The native owner checks custody, the full ticket snapshot and original intent. No approval, status, primary, Git, or CLI upsert effect."),
  ...["capabilities", "inspect"].map(action => nativeEntry(`ticket.branch.${action}`, "pa_ticket_branch", action, "read", `${pi}pi-extension/ticket-branch-tool.ts`,
    "explicitly selected ticket.branch-observe; registered repository and associated ticket; no ref or link writes, checkout, lease, or launch")),
  nativeEntry("private-release.create", "pa_private_release_json", "create", "write", `${pi}pi-extension/private-release-tool.ts`,
    "authenticated foreground Linux Pi/Rogue-One deployment artifact owner",
    "Exclusively creates one bounded, sensitive-checked release JSON file in the current deployment’s owned private release-prep task directory and verifies exact bytes. No caller-supplied path, overwrite, shell-output exception, release authorization or AWS effect."),
  nativeEntry("private-release.verify", "pa_private_release_json", "verify", "read", `${pi}pi-extension/private-release-tool.ts`,
    "authenticated foreground Linux Pi/Rogue-One deployment artifact owner",
    "Reopens one named private release JSON file in the current deployment and compares its expected digest under the same ownership, mode and content checks. Returns metadata only and creates no files or directories."),
  // Native-only operations are not invented CLI subcommands. Exact profile and
  // journal semantics remain with these source handlers; no binding is inferred.
  ...["admit", "revise", "request-step", "reconcile"].map(action => nativeEntry(`workflow.native.${action}`, "pa_workflow", action, "write", `${pi}pi-extension/workflow.ts`, "selected workflow journal",
    action === "request-step" || action === "reconcile" ? "The selected workflow owner verifies exact permission and report bytes when required. Publication and queueing are separate effects; only the native queue owner may use its exact pending intent under custody checks. Generic ticket administration remains blocked by unsettled effects." : undefined)),
  ...["capture", "recover", "adopt", "revoke"].map(action => nativeEntry(`decision.native.${action}`, "pa_decision", action, "write", `${pi}pi-extension/workflow.ts`, "native foreground decision",
    action === "capture" || action === "recover" ? "Native foreground consent binds the exact selected subject. Report-bound v2 verifies the HTML and both exports; retained v1 decisions keep their original scope. This does not publish or queue." : undefined)),
  ...["capabilities", "status", "discover", "context", "show", "read", "compare", "branch-inspect", "check"].map(action => nativeEntry(`document.native.${action}`, "pa_document", action, "read", `${pi}pi-extension/document-tool.ts`, "versioned document session",
    action === "check" ? "Structural source validation only; no snapshot or approval is persisted. New own-deployment artifact intake requires the selected policy document.package owner and exact authenticated deployment; all members are checked before reading. Retained frozen-source continuation is separate; no repository write or publication grant follows." : undefined)),
  ...["ticket-create", "draft", "freeze", "present", "capture", "revoke", "confirm", "confirm-revoke", "publish", "queue"].map(action => nativeEntry(`document.native.${action}`, "pa_document", action, "write", `${pi}pi-extension/document-tool.ts`, "versioned document package and decision",
    action === "draft" || action === "freeze" ? `${action === "draft" ? "Writes an unsigned text draft with exact content CAS" : "Persists an unapproved immutable package snapshot"}. New own-deployment artifact authoring/intake requires the selected policy document.package owner and exact authenticated deployment, not a path-shaped grant. Retained profiles are not upgraded; no repository write, approval, publication, ref/link, queue or runner authority follows.` : undefined)),
  nativeEntry("document.native.publication-diagnose", "pa_document", "publication-diagnose", "read", `${pi}pi-extension/document-tool.ts`, "qualified policy-profile document.package; exact retained publication intent; read-only"),
  nativeEntry("document.native.publication-retire", "pa_document", "publication-retire", "write", `${pi}pi-extension/document-tool.ts`, "qualified policy-profile document.package; eligible fresh unpublished intent and exact native retirement consent; no publication or queue"),
  nativeEntry("handoff.plan-status", "pa_handoff", "plan-status", "read", `${pi}pi-extension/handoff-tool.ts`, "v2-only selected same-session original plan; existing-file-only process authentication and intent/ticket/audit observation; no initialization, repair, foreign-origin adoption or effect admission"),
  nativeEntry("handoff.status", "pa_handoff", "status", "read", `${pi}pi-extension/handoff-tool.ts`, "selected document.handoff; v1 original caller only, v2 shared local show with immutable origin and separate effect states"),
  ...["show", "preflight", "request", "decide", "refresh"].map(action => nativeEntry(`handoff.${action}`, "pa_handoff", action, ["show", "preflight"].includes(action) ? "read" : "write", `${pi}pi-extension/handoff-tool.ts`,
    action === "refresh" ? "v2-only exact stale predecessor/plan/link and complete-ticket CAS; no approval or dependent effects"
      : action === "preflight" ? "v2-only read-only eligibility/local-develop observation; no stale history append or effect grant"
        : "v2-only immutable document.local-review + document.handoff + document.package; local-unverified decision owner, not authenticated human consent")),
  ...["intake", "stage", "plan", "prepare-review", "review", "revoke", "publish", "complete-branch", "queue"].map(action => nativeEntry(`handoff.${action}`, "pa_handoff", action, "write", `${pi}pi-extension/handoff-tool.ts`,
    action === "revoke" ? "v1 native foreground revocation; v2 request-only revocation finalized by decide using original pre-request revision/key; no rollback"
      : "explicit native finite handoff owner; v2 fresh selected continuation rechecks current caller and exact ended origin/custody; no retained grant upgrade, checkout or launch",
    action === "review" ? "The v2 foreground review observes the original request and returns its canonical shared decision across request/view/capture boundaries; detachment is not a shared Cancel or a new approval. Local-unverified outcomes are not authenticated human consent. The v1 genuine foreground evidence owner is unchanged; publication, ref/link, queue and runner effects remain separately admitted." : undefined)),
  nativeEntry("handoff.open", "pa_handoff", "open", "resource", `${pi}pi-extension/handoff-tool.ts`, "verified native delivery; operator-approved system-default-browser fallback only, no isolation/viewing qualification"),
  ...["capabilities", "read"].map(action => nativeEntry(`workspace.${action}`, "pa_workspace", action, "read", `${pi}pi-extension/workspace-tool.ts`, "versioned document workspace")),
  ...["write", "import", "run"].map(action => nativeEntry(`workspace.${action}`, "pa_workspace", action, "write", `${pi}pi-extension/workspace-tool.ts`, "confined document workspace")),
  ...["request", "status", "retry"].map(action => nativeEntry(`preparation.${action}`, "pa_preparation", action, action === "status" ? "read" : "write", `${pi}pi-extension/prepared-workflow.ts`, "retained preparation owner")),
  ...["status", "activate", "bind", "deactivate"].map(action => nativeEntry(`workflow-policy.${action}`, "pa_workflow_policy", action, action === "status" ? "read" : "write", `${pi}pi-extension/prepared-workflow.ts`, "native optional workflow policy")),
  ...["status", "report", "observe", "plan", "advance", "select", "settle", "attempt", "resolve", "candidate", "accept"].map(action => nativeEntry(`execution.${action}`, "pa_execution", action, action === "status" ? "read" : "write", `${pi}pi-extension/prepared-workflow.ts`, "retained execution custody")),
  ...["capture", "observe-delivery", "publish", "status", "settle"].map(action => nativeEntry(`phase-report.${action}`, "pa_phase_report", action, action === "status" ? "read" : "write", `${pi}pi-extension/prepared-workflow.ts`, "native phase report")),
  nativeEntry("phase-report.attach-actual", "pa_phase_report", "attach-actual", "write", `${pi}pi-extension/prepared-workflow.ts`, "existing native phase report and audited ticket-reference owners",
    "Persists an exact reviewed plan + native report/candidate comparison and immutable locator, then adds nonprimary orch/impl/attachment refs through the existing ticket owner. AC dispositions and actual-only scope remain labelled narrative, not acceptance. No reviewed plan rewrite, primary/status change, new report store or execution grant."),
  nativeEntry("phase-report.observe-actual", "pa_phase_report", "observe-actual", "write", `${pi}pi-extension/prepared-workflow.ts`, "existing native report foreground observation and attachment owners",
    "Appends exact-bound local-unverified human UAT evidence and its comparison attachment after an explicit foreground observation; preserves earlier Not run/Pending evidence. It is not a read, authenticated identity, source/installed/browser evidence or automatic acceptance. No plan/primary/lifecycle rewrite or execution grant."),
  nativeEntry("feature.update", "pa_feature_update", "update", "write", `${pi}pi-extension/prepared-workflow.ts`, "expected-remote feature update"),
  nativeEntry("borrow.approval", "pa_dirty_borrow_approval", "request", "write", `${pi}pi-extension/dirty-borrow-approval.ts`, "native foreground dirty borrow decision"),
]);

/** Independent high-risk invariants complement (not replace) semantic source review. */
const mustNotRead = new Set(["deploy.manager", "manager.native.write", "manager.native.commit", "manager.native.handback", "manager.native.reconcile", "manager.native.reserve-direct", "manager.native.delegate", "manager.native.check", "health.save", "status.wait", "deploy.preview", "evaluate.preview", "pi.reconcile-child.apply", "pi.reconcile-terminal.apply", "pi.reconcile-terminal-settlement.apply", "pi.ticket-worktree.refresh-head", "operation.run", "serve.status", "serve.start", "serve.restart", "auto.scan", "auto.foreground", "auto.tick", "auto.shortlist.foreground", "auto.policy.review", "document.review.stdin", "document.review.serve", "handoff.request", "handoff.decide", "handoff.refresh"]);
// Exact closure for reconciled finite variants, including reads. This is an
// independent semantic guard, not an executable admission/dispatch table.
const finiteEffects: Readonly<Record<string, InteractionEffect>> = Object.freeze({
  "sensitive-policy.help": "read", "sensitive-policy.status": "read", "sensitive-policy.replace": "sensitive",
  "sessions.dashboard": "resource", "sessions.dashboard-help": "read",
  "evidence-workspace.help": "read", "evidence-workspace.check": "read", "evidence-workspace.lookup": "read",
  "ticket.native.inspect": "read", "ticket.native.create": "write", "ticket.native.update": "write",
  "ticket.native.set-status": "write", "ticket.native.comment": "write",
  "ticket.native.archive": "write", "ticket.native.unarchive": "write", "ticket.native.move": "write",
  "ticket.reference.list": "read", "ticket.reference.resolve": "read", "ticket.reference.preflight": "read", "ticket.reference.add": "write", "ticket.reference.add-if-missing": "write", "ticket.reference.remove": "write", "ticket.reference.replace": "write",
  "ticket.status.inspect": "read", "ticket.status.set": "write",
  "ticket.report.capabilities": "read", "ticket.report.list": "read", "ticket.report.resolve": "read", "ticket.report.add-if-missing": "write",
  "ticket.branch.capabilities": "read", "ticket.branch.inspect": "read",
  "private-release.create": "write", "private-release.verify": "read",
  "document.content-review.prepare": "write", "document.content-review.list": "read", "document.content-review.show": "read",
  "document.content-review.review": "write", "document.content-review.request": "write", "document.content-review.decide": "write",
  "document.content-publication.authorize": "write", "document.content-publication.status": "read", "document.content-publication.publish": "write",
  "document.content-publication.revoke": "write", "document.content-publication.supersede": "write",
  "document.review.list": "read", "document.review.show": "read", "document.review.sign": "write",
  "phase-report.attach-actual": "write", "phase-report.observe-actual": "write", "ticket.planned-actual": "read", "resource.selected.read": "read",
});
const operatorFamilies = new Set(["signal", "repo-setup", "schedule"]);
const operatorOperations = new Set(["serve.start", "serve.restart", "sensitive-policy.replace", "sessions.dashboard"]);
export function validateInteractionCatalogue(rows: readonly CatalogueEntry[]): string[] {
  const issues = new Set<string>();
  const ids = new Set<string>();
  const forms = new Set<string>();
  for (const row of rows) {
    if (ids.has(row.operationId)) issues.add("duplicate-operation");
    ids.add(row.operationId);
    if (!/^[a-z][a-z0-9.-]{0,127}$/.test(row.operationId) || row.family !== row.operationId.split(".")[0]) issues.add("invalid-identity");
    if (row.version !== INTERACTIONS_VERSION || !INTERACTION_EFFECTS.includes(row.effectClass) || !INTERACTION_DISPOSITIONS.includes(row.targetDisposition)) issues.add("invalid-contract");
    if (row.cliForms.length === 0 && row.nativeForms.length === 0) issues.add("missing-operation-form");
    if (row.channels.includes("cli") !== (row.cliForms.length > 0) || row.channels.includes("native") !== (row.nativeForms.length > 0)) issues.add("invalid-channel");
    for (const form of [...row.cliForms, ...row.nativeForms, ...row.aliases]) {
      if (forms.has(form)) issues.add("duplicate-cli-form");
      forms.add(form);
    }
    if (!row.owner || !row.reason || !row.supportedNextStep || row.requiredContext.length === 0) issues.add("missing-owner-guidance");
    if (row.nativeBinding && (!row.requestSchemaRef || !row.resultSchemaRef)) issues.add("unbound-schema");
    if (mustNotRead.has(row.operationId) && row.effectClass === "read") issues.add("effect-regression");
    if (Object.hasOwn(finiteEffects, row.operationId)) {
      if (row.effectClass !== finiteEffects[row.operationId]) issues.add("effect-regression");
      if (row.nativeBinding !== null || row.delegationBinding !== null || row.requestSchemaRef !== null || row.resultSchemaRef !== null) issues.add("source-binding-regression");
    }
    if ((operatorFamilies.has(row.family) || operatorOperations.has(row.operationId)) && row.targetDisposition !== "operator-only") issues.add("operator-boundary");
    if (row.targetDisposition === "deprecated" && !row.replacementId) issues.add("missing-replacement");
  }
  for (const id of [...mustNotRead, ...Object.keys(finiteEffects)]) if (!ids.has(id)) issues.add("missing-effect-variant");
  for (const row of rows) {
    if (row.replacementId) {
      const target = rows.find(candidate => candidate.operationId === row.replacementId);
      if (!target || target.targetDisposition === "deprecated" || row.replacementId === row.operationId) issues.add("orphan-replacement");
    }
  }
  return [...issues].sort();
}
