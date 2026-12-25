import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { isCanonicalTicketId } from "../tickets/validate.js";
import { spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, resolve } from "node:path";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";

export const MAX_TREEHOUSE_JSON_BYTES = 1024 * 1024;
export const TREEHOUSE_TIMEOUT_MS = 15_000;
export const SUPPORTED_TREEHOUSE_VERSION = "3.1.8";
const MAX_VERSION_BYTES = 256;
const MAX_FIELD = 4_096;

export interface TreehouseLeaseEvidence {
  readonly path: string;
  readonly leaseId: string;
  readonly leaseHolder: string;
  readonly leasedAt?: string;
}

export interface TreehouseStatusEntry {
  readonly path: string;
  readonly leased: boolean;
  readonly leaseId?: string;
  readonly leaseHolder?: string;
  readonly leasedAt?: string;
}

/** A completed command failure. Only a get exit can support a refusal decision. */
export class TreehouseCommandExitError extends Error {
  constructor(readonly operation: "get" | "status", readonly status: number, message: string) {
    super(message);
  }
}

export interface TreehouseCommandResult {
  readonly status: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly error?: Error;
}

export type TreehouseCommandRunner = (args: readonly string[], cwd: string) => TreehouseCommandResult;

export interface TreehouseClientOptions {
  readonly run?: TreehouseCommandRunner;
  readonly binary?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Explicit tracked-run route only; still validates the bounded JSON contract. */
  readonly protocol?: "pinned" | "validated-json";
}

export function deriveTreehouseLeaseHolder(repoKey: string, ticketId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repoKey) || !isCanonicalTicketId(ticketId)) {
    throw treehouseError("deterministic lease holder inputs are malformed", "use the canonical registered repository key and exact ticket ID");
  }
  return `pa:${repoKey}:${ticketId}`;
}

export class TreehouseClient {
  private readonly run: TreehouseCommandRunner;
  private binary: string;
  private readonly protocol: NonNullable<TreehouseClientOptions["protocol"]>;
  constructor(options: TreehouseClientOptions = {}) {
    const env = options.env ?? process.env;
    this.protocol = options.protocol ?? "pinned";
    this.binary = options.binary ?? env["PA_TREEHOUSE_BINARY"] ?? "treehouse";
    let resolvedRunner: TreehouseCommandRunner | undefined;
    this.run = options.run ?? ((args, cwd) => {
      if (!resolvedRunner) {
        this.binary = resolveExecutable(this.binary, options.env ?? process.env);
        resolvedRunner = defaultRunner(this.binary, options.env);
      }
      return resolvedRunner(args, cwd);
    });
  }

  /** Read-only and repeated before every JSON command, including direct allocation. */
  preflight(canonicalRepoRoot: string): void {
    const root = absolutePath(canonicalRepoRoot, "canonical repository root");
    let result: TreehouseCommandResult;
    try { result = this.run(["--version"], root); }
    catch (error) { throw this.versionError("unavailable executable", error instanceof Error ? error : undefined); }
    if (result.error || result.status !== 0) throw this.versionError("version probe failed (missing executable, timeout, or nonzero exit)",
      result.error ?? (result.status === 127 ? Object.assign(new Error("evidence command unavailable (exit 127)"), { code: "COMMAND_UNAVAILABLE" }) : undefined));
    if (result.stdout.length > MAX_VERSION_BYTES || result.stdout.includes(0)) throw this.versionError("invalid bounded version output");
    let version: string;
    try { version = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout); }
    catch { throw this.versionError("invalid UTF-8 version output"); }
    if (version !== `v${SUPPORTED_TREEHOUSE_VERSION}\n` && version !== `v${SUPPORTED_TREEHOUSE_VERSION}`) {
      // Never echo arbitrary subprocess output or stderr (which can contain secrets).
      const actual = /^v?\d{1,5}\.\d{1,5}\.\d{1,5}\n?$/.test(version) ? version.trim() : "unrecognized version output";
      throw this.versionError(actual);
    }
  }

  private versionError(actual: string, cause?: Error): Error {
    return treehouseError(`expected Treehouse v${SUPPORTED_TREEHOUSE_VERSION}; executable ${bounded(this.binary.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?"), 300)}; actual ${actual}`,
      `use packaged PPA or nix develop; source launches require PA_TREEHOUSE_BINARY pointing to exact v${SUPPORTED_TREEHOUSE_VERSION}; no lease or branch changes were requested`, cause);
  }

  status(canonicalRepoRoot: string): readonly TreehouseStatusEntry[] {
    return this.readStatus(canonicalRepoRoot).entries;
  }

  /** A slot with no lease is not necessarily free (it can still be busy). */
  inspectAvailability(canonicalRepoRoot: string): { entries: readonly TreehouseStatusEntry[]; hasAvailable: boolean } {
    const { entries, states } = this.readStatus(canonicalRepoRoot);
    return { entries, hasAvailable: entries.some((entry, i) => !entry.leased && states[i] === "available") };
  }

  /** Internal effect port. Caller owns the operator approval and PA exclusion.
   * stdin is closed; never inherit the operator's reply or approve cleaning. */
  requestConditionalReturn(canonicalRepoRoot: string, lease: TreehouseLeaseEvidence, proof: "vacant" | "absent" = "vacant"): "released" | "unknown" | "refused" {
    const root = absolutePath(canonicalRepoRoot, "canonical repository root");
    const path = absolutePath(lease.path, "worktree path");
    const id = requiredField(lease.leaseId, "lease ID");
    const holder = requiredField(lease.leaseHolder, "lease holder");
    let attempted = false;
    try {
      if (realpathSync.native(path) !== path) return "refused";
      const before = statSync(path, { bigint: true });
      if (!before.isDirectory()) return "refused";
      attempted = true;
      const result = this.run(["return", `--if-lease-id=${id}`, `--if-lease-holder=${holder}`, "--", path], root);
      if (result.error || result.status !== 0) return "unknown";
      const { entries, states, processCounts } = this.readStatus(root);
      // Pi's foreground prompt promises a vacant target. Automation tracks
      // the original lease separately from the pool's current capacity.
      if (proof === "vacant") {
        const index = entries.findIndex(row => row.path === path && !row.leased);
        return index >= 0 && states[index] === "available" ? "released" : "unknown";
      }
      const unleasedStates = new Set<unknown>(["available", "in-use", "dirty", "you're here", "damaged", "locked", "unverified"]);
      // A successor can acquire immediately. Verify absence across the whole
      // inventory and continuity of the physical slot, independently of vacancy.
      const after = statSync(path, { bigint: true });
      if (realpathSync.native(path) !== path || before.dev !== after.dev || before.ino !== after.ino
        || !entries.some(row => row.path === path)
        || entries.some((row, i) => row.leaseId === id || processCounts[i] === undefined || (row.leased ? states[i] !== "leased" : !unleasedStates.has(states[i]))
          || (row.leased && (!row.leaseId?.trim() || !row.leaseHolder?.trim()
            || /[\p{Cc}\p{Cf}]/u.test(row.leaseId + row.leaseHolder))))) return "unknown";
      return "released";
    } catch { return attempted ? "unknown" : "refused"; }
  }

  inspectReturnTarget(canonicalRepoRoot: string, expected: TreehouseLeaseEvidence): "matches" | "busy" | "changed" {
    const { entries, states, processCounts } = this.readStatus(canonicalRepoRoot);
    const matches = entries.filter(row => row.leaseHolder === expected.leaseHolder);
    const index = entries.findIndex(row => row.path === expected.path);
    if (matches.length !== 1 || index < 0 || entries[index]?.leaseId !== expected.leaseId
      || entries[index]?.leaseHolder !== expected.leaseHolder || states[index] !== "leased") return "changed";
    return processCounts[index] === 0 ? "matches" : "busy";
  }

  /** Ordinary pinned status can veto a manual return. It cannot prove visibility. */
  manualInventory(root: string) {
    const { entries, value } = this.readStatus(root, true);
    return entries.map((entry, i) => {
      const row = value[i];
      if (!["available", "leased", "in-use", "dirty", "you're here", "damaged", "locked", "unverified"].includes(row.status)
        || !Array.isArray(row.processes)
        || entry.leased && (row.status !== "leased" || !entry.leaseHolder || !entry.leaseId))
        throw new Error("Incomplete manual inventory");
      const attention = ["locked", "destroying", "blocked", "caught", "owner_pid", "owner_started_at",
        "pending_process", "pending_thread", "branch_error", "recovery_reason", "recovery_backup"].some(key => !!row[key]);
      return { ...entry, state: String(row.status), processes: row.processes.length as number, attention,
        branch: row.branch as string | undefined, detached: row.detached === true };
    });
  }

  private readStatus(canonicalRepoRoot: string, strict = false) {
    const bytes = this.invoke(["status", "--json"], canonicalRepoRoot);
    const value = strict ? strictInventory(bytes) : parseJson(bytes, "status --json");
    if (!Array.isArray(value)) {
      throw treehouseError("status JSON must be one top-level array", `reconcile the pinned Treehouse v${SUPPORTED_TREEHOUSE_VERSION} executable and retry`);
    }
    const entries = value.map((item, index) => parseStatusEntry(item, `status[${index}]`));
    rejectDuplicates(entries);
    return { value, entries: Object.freeze(entries), states: value.map(item => item.status), processCounts: value.map(item => item.processes?.length) };
  }

  getLease(canonicalRepoRoot: string, holder: string, options: { noFetch?: boolean } = {}): TreehouseLeaseEvidence {
    requiredField(holder, "lease holder");
    const value = parseJson(this.invoke(["get", "--lease", "--lease-holder", holder, "--json", ...(options.noFetch ? ["--no-fetch"] : [])], canonicalRepoRoot), "get --lease --json");
    const entry = parseLease(value, "lease allocation");
    if (entry.leaseHolder !== holder) throw treehouseError(`Treehouse returned holder ${entry.leaseHolder} instead of ${holder}`, "preserve the acquired lease and reconcile its identity before retrying");
    return Object.freeze(entry);
  }

  acquireOrReuse(canonicalRepoRoot: string, repoKey: string, ticketId: string): TreehouseLeaseEvidence {
    const holder = deriveTreehouseLeaseHolder(repoKey, ticketId);
    const matches = this.status(canonicalRepoRoot).filter((entry) => entry.leased && entry.leaseHolder === holder);
    if (matches.length > 1) throw treehouseError(`found ${matches.length} leases for deterministic holder ${holder}`, "preserve all Treehouse leases and reconcile duplicates interactively");
    if (matches.length === 1) return Object.freeze(asLease(matches[0]!));
    return this.getLease(canonicalRepoRoot, holder);
  }

  /** Selection only: absence rejects rather than falling back to allocation. */
  selectExisting(canonicalRepoRoot: string, repoKey: string, ticketId: string): TreehouseLeaseEvidence {
    const holder = deriveTreehouseLeaseHolder(repoKey, ticketId);
    const matches = this.status(canonicalRepoRoot).filter((entry) => entry.leased && entry.leaseHolder === holder);
    if (matches.length !== 1) {
      throw treehouseError(`expected one existing leased checkout for ${holder}, found ${matches.length}`, "reconcile missing or duplicate Treehouse lease evidence without allocation");
    }
    return Object.freeze(asLease(matches[0]!));
  }

  authenticatePrepared(canonicalRepoRoot: string, repoKey: string, ticketId: string, physicalCwd: string): TreehouseLeaseEvidence {
    const holder = deriveTreehouseLeaseHolder(repoKey, ticketId);
    const cwd = absolutePath(physicalCwd, "operator-prepared CWD");
    const matches = this.status(canonicalRepoRoot).filter((entry) => entry.leased && entry.leaseHolder === holder);
    if (matches.length !== 1) {
      throw treehouseError(`expected one leased checkout for ${holder}, found ${matches.length}`, "reconcile missing or duplicate Treehouse lease evidence before launch");
    }
    const lease = asLease(matches[0]!);
    if (lease.path !== cwd) throw treehouseError(`prepared CWD ${cwd} does not equal leased path ${lease.path}`, "cd to the exact physical leased checkout; explicit worktree path input is forbidden");
    return Object.freeze(lease);
  }

  private invoke(args: readonly ["get" | "status", ...string[]], cwd: string): Buffer {
    const root = absolutePath(canonicalRepoRoot(cwd), "canonical repository root");
    if (this.protocol === "pinned") this.preflight(root);
    const result = this.run(args, root);
    if (result.error || result.status !== 0) {
      const detail = result.error?.message ?? (result.stderr.toString("utf8").trim() || `exit ${result.status ?? "unknown"}`);
      const failure = treehouseError(`treehouse ${args.join(" ")} failed: ${bounded(detail, 600)}`, `verify Treehouse v${SUPPORTED_TREEHOUSE_VERSION} and preserve any lease created before retrying`,
        result.error ?? (result.status === 127 ? Object.assign(new Error("evidence command unavailable (exit 127)"), { code: "COMMAND_UNAVAILABLE" }) : undefined));
      if (!result.error && result.status !== null && result.status !== 127 && Number.isInteger(result.status)) {
        throw new TreehouseCommandExitError(args[0], result.status, failure.message);
      }
      throw failure;
    }
    if (result.stdout.length === 0) throw treehouseError(`treehouse ${args.join(" ")} returned empty stdout`, "require bounded machine-readable JSON output");
    if (result.stdout.length > MAX_TREEHOUSE_JSON_BYTES) throw treehouseError(`treehouse JSON exceeded ${MAX_TREEHOUSE_JSON_BYTES} bytes`, "reduce/reconcile pool evidence before retrying");
    return result.stdout;
  }
}

function parseStatusEntry(value: unknown, label: string): TreehouseStatusEntry {
  if (!isRecord(value)) throw treehouseError(`${label} is not an object`, "repair malformed Treehouse status evidence");
  const allowed = new Set(["name", "path", "status", "processes", "leased", "lease_id", "lease_holder", "leased_at", "flavor", "owner_pid", "owner_started_at", "pending_process", "pending_thread", "locked", "destroying", "blocked", "caught", "checked_at", "branch", "detached", "branch_error", "recovery_reason", "recovery_backup"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw treehouseError(`${label} contains an unexpected field`, `use the pinned Treehouse v${SUPPORTED_TREEHOUSE_VERSION} JSON contract`);
  for (const field of ["name", "status", "flavor", "owner_started_at", "pending_process", "pending_thread", "checked_at", "branch", "branch_error", "recovery_reason", "recovery_backup"] as const) {
    if (value[field] !== undefined && (typeof value[field] !== "string" || value[field].length > MAX_FIELD || value[field].includes("\0"))) throw treehouseError(`${label}.${field} has an unexpected type or malformed value`, "repair malformed Treehouse status evidence");
  }
  if (value["detached"] === true && value["branch"]) throw treehouseError(`${label} has contradictory branch/detached evidence`, "reconcile branch evidence without changing any lease");
  for (const field of ["leased", "locked", "destroying", "blocked", "caught", "detached"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "boolean") throw treehouseError(`${label}.${field} has an unexpected type`, "repair malformed Treehouse status evidence");
  }
  if (value["owner_pid"] !== undefined && (!Number.isInteger(value["owner_pid"]) || Number(value["owner_pid"]) <= 0)) throw treehouseError(`${label}.owner_pid is malformed`, "repair malformed Treehouse status evidence");
  if (value["processes"] !== undefined && !Array.isArray(value["processes"])) throw treehouseError(`${label}.processes has an unexpected type`, "repair malformed Treehouse status evidence");
  const path = absolutePath(requiredField(value["path"], `${label}.path`), `${label}.path`);
  const leaseId = optionalLeaseIdentityField(value["lease_id"], `${label}.lease_id`);
  const leaseHolder = optionalLeaseIdentityField(value["lease_holder"], `${label}.lease_holder`);
  const leasedAt = optionalTimestamp(value["leased_at"], `${label}.leased_at`);
  const leaseFlag = value["leased"];
  const status = value["status"];
  const statusClaimsLease = status === "leased";
  const statusClaimsFree = typeof status === "string" && status !== "leased";
  const hasLeaseMetadata = leaseId !== undefined || leaseHolder !== undefined || leasedAt !== undefined;
  const hasCompleteIdentity = leaseId !== undefined && leaseHolder !== undefined;
  if ((leaseFlag === false || statusClaimsFree) && hasLeaseMetadata) {
    throw treehouseError(`${label} declares a non-leased state while retaining lease metadata`, "clear the stale lease fields or restore a truthful active lease before launch");
  }
  if ((leaseFlag === false && statusClaimsLease) || (leaseFlag === true && statusClaimsFree)) {
    throw treehouseError(`${label}.leased contradicts ${label}.status`, "repair contradictory Treehouse status evidence before launch");
  }
  const leased = leaseFlag === true || statusClaimsLease || (leaseFlag === undefined && status === undefined && hasLeaseMetadata);
  if (leased && !hasCompleteIdentity) {
    throw treehouseError(`${label} has incomplete lease identity; leased entries require both lease_id and lease_holder`, "reconcile the Treehouse lease before launch");
  }
  if (!leased && (leaseId !== undefined || leaseHolder !== undefined)) {
    throw treehouseError(`${label} has lease identity without a leased state`, "reconcile the Treehouse lease before launch");
  }
  return Object.freeze({ path, leased, ...(leaseId ? { leaseId } : {}), ...(leaseHolder ? { leaseHolder } : {}), ...(leasedAt ? { leasedAt } : {}) });
}

function parseLease(value: unknown, label: string): TreehouseLeaseEvidence {
  if (!isRecord(value)) throw treehouseError(`${label} JSON is not an object`, "require the pinned Treehouse lease JSON schema");
  const allowed = new Set(["name", "path", "status", "leased", "lease_id", "lease_holder", "leased_at", "flavor", "base_branch"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw treehouseError(`${label} contains an unexpected field`, `use the pinned Treehouse v${SUPPORTED_TREEHOUSE_VERSION} JSON contract`);
  for (const field of ["name", "status", "flavor", "base_branch"] as const) if (value[field] !== undefined && (typeof value[field] !== "string" || value[field].length > MAX_FIELD || value[field].includes("\0"))) throw treehouseError(`${label}.${field} has an unexpected type or malformed value`, "repair malformed Treehouse allocation evidence");
  if (value["status"] !== undefined && value["status"] !== "leased") throw treehouseError(`${label}.status contradicts allocation`, "preserve and reconcile the allocation");
  if (value["leased"] !== undefined && value["leased"] !== true) throw treehouseError(`${label}.leased must be true`, "preserve and reconcile the allocation");
  const leasedAt = optionalTimestamp(value["leased_at"], `${label}.leased_at`);
  return {
    path: absolutePath(requiredField(value["path"], `${label}.path`), `${label}.path`),
    leaseId: requiredField(value["lease_id"], `${label}.lease_id`),
    leaseHolder: requiredField(value["lease_holder"], `${label}.lease_holder`),
    ...(leasedAt ? { leasedAt } : {}),
  };
}

function asLease(entry: TreehouseStatusEntry): TreehouseLeaseEvidence {
  if (!entry.leased || !entry.leaseId || !entry.leaseHolder) throw treehouseError("matching status entry lacks complete lease identity", "reconcile Treehouse status before launch");
  return { path: entry.path, leaseId: entry.leaseId, leaseHolder: entry.leaseHolder, ...(entry.leasedAt ? { leasedAt: entry.leasedAt } : {}) };
}

function rejectDuplicates(entries: readonly TreehouseStatusEntry[]): void {
  const paths = new Set<string>();
  const leaseIds = new Set<string>();
  for (const entry of entries) {
    if (paths.has(entry.path)) throw treehouseError(`status JSON repeats path ${entry.path}`, "reconcile duplicate Treehouse evidence");
    paths.add(entry.path);
    if (entry.leaseId) {
      if (leaseIds.has(entry.leaseId)) throw treehouseError(`status JSON repeats lease ID ${entry.leaseId}`, "reconcile duplicate Treehouse evidence");
      leaseIds.add(entry.leaseId);
    }
  }
}

// The duplicate-aware parser accepts an object root. Require exactly one
// property so trailing input cannot inject another field into the envelope.
function strictInventory(bytes: Buffer): unknown {
  const envelope = Buffer.concat([Buffer.from('{"slots":'), bytes, Buffer.from("}")]);
  const parsed = parseReviewEvidenceJson(envelope, "Treehouse status", MAX_TREEHOUSE_JSON_BYTES + 10);
  if (!isRecord(parsed) || Object.keys(parsed).length !== 1) throw new Error("Invalid status array");
  return parsed.slots;
}

function parseJson(bytes: Buffer, command: string): unknown {
  if (bytes.includes(0)) throw treehouseError(`${command} JSON contains NUL bytes`, "reject truncated or mixed machine output");
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw treehouseError(`${command} stdout is not one valid UTF-8 JSON value`, "ignore human stderr and require complete machine-readable stdout"); }
}

function resolveExecutable(binary: string, env: NodeJS.ProcessEnv): string {
  const candidates = binary.includes("/") ? [binary] : (env["PATH"] ?? "").split(delimiter).filter(Boolean).map((dir) => resolve(dir, binary));
  for (const candidate of candidates) {
    try { accessSync(candidate, constants.X_OK); return realpathSync(candidate); } catch { /* next PATH entry */ }
  }
  throw Object.assign(new Error("Treehouse executable unavailable"), { code: "ENOENT" });
}

function defaultRunner(binary: string, envOverride?: NodeJS.ProcessEnv): TreehouseCommandRunner {
  return (args, cwd) => {
    const inheritedEnv = envOverride ?? process.env;
    const env = args[0] === "return" ? { ...inheritedEnv, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
      GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "false" } : inheritedEnv;
    const result = spawnSync(binary, [...args], { cwd, env, encoding: "buffer", stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_TREEHOUSE_JSON_BYTES + 1, timeout: TREEHOUSE_TIMEOUT_MS, killSignal: "SIGKILL" });
    return { status: result.status, stdout: Buffer.from(result.stdout ?? Buffer.alloc(0)), stderr: Buffer.from(result.stderr ?? Buffer.alloc(0)), ...(result.error ? { error: result.error } : {}) };
  };
}

function requiredField(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_FIELD || value.includes("\0")) throw treehouseError(`${label} is missing or malformed`, "repair Treehouse JSON evidence before retrying");
  return value;
}
function optionalField(value: unknown, label: string): string | undefined { return value === undefined || value === null ? undefined : requiredField(value, label); }
function optionalLeaseIdentityField(value: unknown, label: string): string | undefined {
  if (value === "") return undefined;
  return optionalField(value, label);
}
function optionalTimestamp(value: unknown, label: string): string | undefined {
  const field = optionalField(value, label);
  if (field !== undefined && !Number.isFinite(Date.parse(field))) throw treehouseError(`${label} is not a valid timestamp`, "repair Treehouse JSON evidence before retrying");
  return field;
}
function absolutePath(value: string, label: string): string { if (!isAbsolute(value) || resolve(value) !== value) throw treehouseError(`${label} must be an absolute normalized path`, "use the exact physical Treehouse path"); return value; }
function canonicalRepoRoot(value: string): string { return value; }
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function bounded(value: string, max: number): string { return value.length <= max ? value : `${value.slice(0, max - 3)}...`; }
function treehouseError(reason: string, resume: string, cause?: Error): Error {
  return new Error(formatBoundedFiveFieldDiagnostic({
    condition: "Treehouse ticket checkout admission",
    source: `bounded Treehouse v${SUPPORTED_TREEHOUSE_VERSION} JSON subprocess boundary`,
    reason,
    correction: "preserve all Treehouse leases and branches; do not return, prune, destroy, or force",
    resumeAction: resume,
  }), cause ? { cause } : undefined);
}
