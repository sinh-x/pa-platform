import Database from "better-sqlite3";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { readReviewEvidenceFile, ReviewContractError } from "../validation/review-contract.js";
import { dirname } from "node:path";
import { getRegistryDbPath } from "../paths.js";

let singleton: Database.Database | null = null;
const SCHEMA_VERSION = 23;

export function assertCurrentRegistrySchema(db: Database.Database): void {
  const version = db.prepare("SELECT value FROM _meta WHERE key='schema_version'").pluck().get();
  if (version !== String(SCHEMA_VERSION)) throw new RegistryReadError("registry-unsafe");
}
export const REGISTRY_NATIVE_BINDING_ENV = "PA_SQLITE_NATIVE_BINDING";

export interface RegistryNativeAddonEvidence {
  node: string;
  modules: string;
  v8: string;
  addonPath: string;
}

export function getDb(dbPath = getRegistryDbPath()): Database.Database {
  if (singleton && dbPath === getRegistryDbPath()) return singleton;
  if (!existsSync(dirname(dbPath))) mkdirSync(dirname(dbPath), { recursive: true });
  const db = openRegistryDatabase(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  migrate(db);
  if (dbPath === getRegistryDbPath()) singleton = db;
  return db;
}

/** A caller-owned connection for finite journals requiring FULL synchronous
 * durability. Opens only the already initialized registry; never migrates it or
 * changes the historical singleton's settings. The caller must close it. */
export function openDurableRegistryDatabase(): Database.Database {
  const nativeBinding = process.env[REGISTRY_NATIVE_BINDING_ENV]?.trim();
  const db = new Database(getRegistryDbPath(), { fileMustExist: true, ...(nativeBinding ? { nativeBinding } : {}) });
  try {
    db.pragma("busy_timeout = 5000"); db.pragma("foreign_keys = ON"); db.pragma("synchronous = FULL");
    if (db.pragma("journal_mode", { simple: true }) !== "wal" || db.pragma("synchronous", { simple: true }) !== 2) throw new Error("durable registry connection unavailable");
    return db;
  } catch (error) { db.close(); throw error; }
}

export type RegistryReadCause = "registry-missing" | "registry-unreadable" | "registry-unsafe" | "registry-over-limit" | "registry-unstable";
/** Finite infrastructure facts only; never retain paths, SQLite text or OS errors. */
export class RegistryReadError extends Error {
  constructor(readonly reason: RegistryReadCause) { super(reason); }
}
/** Even a readonly SQLite connection may update the live WAL index. */
export class RegistryWalUnsupportedError extends RegistryReadError {
  constructor() { super("registry-unsafe"); }
}

export function readonlyRegistryFailure(error: unknown): RegistryReadError {
  if (error instanceof RegistryReadError) return error;
  if (error instanceof ReviewContractError) {
    if (error.code === "REVIEW_SIZE") return new RegistryReadError("registry-over-limit");
    if (error.code === "REVIEW_SOURCE") return new RegistryReadError("registry-unstable");
  }
  return new RegistryReadError("registry-unreadable");
}

/** Existing registry only: no directory creation, migrations, or writable PRAGMAs. */
export function openReadonlyRegistryDatabase(existingFilesOnly: boolean | "checkpoint" | "manual" = false, timeout?: number): Database.Database {
  try { return openReadonlyRegistryImage(existingFilesOnly, timeout); }
  catch (error) { if (existingFilesOnly) throw readonlyRegistryFailure(error); throw error; }
}
function openReadonlyRegistryImage(existingFilesOnly: boolean | "checkpoint" | "manual", timeout?: number): Database.Database {
  const nativeBinding = process.env[REGISTRY_NATIVE_BINDING_ENV]?.trim();
  const options = { readonly: true, fileMustExist: true, ...(nativeBinding ? { nativeBinding } : {}), ...(timeout !== undefined ? { timeout } : {}) };
  const path = getRegistryDbPath();
  if (existingFilesOnly) {
    const present = (file: string): boolean => {
      try { const stat = lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new RegistryReadError("registry-unsafe"); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    };
    if (!present(path)) throw new RegistryReadError("registry-missing");
    const checkpoint = existingFilesOnly === "checkpoint";
    const hasWal = present(`${path}-wal`);
    if (checkpoint && hasWal) throw new RegistryWalUnsupportedError();
    if (checkpoint && (present(`${path}-shm`) || present(`${path}-journal`))) throw new RegistryReadError("registry-unstable");
    if (!hasWal) {
      // SQLite's ordinary readonly opener can allocate missing WAL/SHM files.
      // A bounded, stable checkpoint image can instead be deserialized in memory.
      // Never ignore an existing WAL (it may contain newer committed authority).
      // An idle operator registry can exceed the preview budget. Retain the
      // same stable no-sidecar read, allocating only the observed file size.
      const manual = existingFilesOnly === "manual";
      const limit = manual ? lstatSync(path).size : 64 * 1024 * 1024;
      if (manual && limit > 256 * 1024 * 1024) throw new RegistryReadError("registry-over-limit");
      let imageBytes: Uint8Array;
      try { imageBytes = readReviewEvidenceFile(path, limit, "checkpointed registry"); }
      catch (error) {
        // For manual reads the allocation bound is the sampled size. Growth
        // since that sample does not establish that the absolute cap was hit.
        if (manual && error instanceof ReviewContractError && error.code === "REVIEW_SIZE")
          throw new RegistryReadError("registry-unstable");
        throw error;
      }
      if (manual && imageBytes.length !== limit) throw new RegistryReadError("registry-unstable");
      const bytes = Buffer.from(imageBytes.buffer, imageBytes.byteOffset, imageBytes.byteLength);
      if (present(`${path}-wal`) || present(`${path}-journal`) || (checkpoint && present(`${path}-shm`))) throw new RegistryReadError("registry-unstable");
      if (bytes.length < 100 || bytes.subarray(0, 16).toString("binary") !== "SQLite format 3\0"
        || ![1, 2].includes(bytes[18]!) || ![1, 2].includes(bytes[19]!)) throw new RegistryReadError("registry-unreadable");
      // Only this private in-memory copy uses rollback header mode. Disk bytes,
      // registry history and live connection settings are never changed.
      bytes[18] = 1; bytes[19] = 1;
      const image = new Database(bytes, { readonly: true, ...(nativeBinding ? { nativeBinding } : {}) });
      if (checkpoint) {
        try {
          assertCurrentRegistrySchema(image);
        } catch (error) { image.close(); throw error; }
      }
      return image;
    }
    if (!present(`${path}-shm`)) throw new RegistryReadError("registry-unstable");
  }
  return new Database(path, options);
}

export function closeDb(): void {
  singleton?.close();
  singleton = null;
}

export function verifyRegistryNativeAddon(addonPath: string): RegistryNativeAddonEvidence {
  const db = openRegistryDatabase(":memory:", addonPath);
  try {
    db.pragma("user_version");
  } finally {
    db.close();
  }
  return {
    node: process.version,
    modules: process.versions.modules ?? "unknown",
    v8: process.versions.v8,
    addonPath,
  };
}

function openRegistryDatabase(dbPath: string, nativeBinding = process.env[REGISTRY_NATIVE_BINDING_ENV]?.trim()): Database.Database {
  return nativeBinding ? new Database(dbPath, { nativeBinding }) : new Database(dbPath);
}

// A dedicated rollback-journal database supplies process-scoped locks.
// Never unlink the file: replacement could admit two owners on different
// inodes. Closing the connection (including process death) releases it.
export function holdTrackedLock(path: string, mode: "start" | "launch" | "supervise" | "recover", identity?: string) {
  const existing = mode === "supervise" || mode === "recover";
  if (existing || existsSync(path)) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw Error("Invalid lock file");
  }
  const nativeBinding = process.env[REGISTRY_NATIVE_BINDING_ENV]?.trim();
  const db = new Database(path, { timeout: 0, fileMustExist: existing, ...(nativeBinding ? { nativeBinding } : {}) });
  try {
    if (db.pragma("journal_mode", { simple: true }) !== "delete") throw Error("Invalid lock mode");
    if (mode === "launch") {
      db.exec("CREATE TABLE owner (identity TEXT PRIMARY KEY)");
      db.prepare("INSERT INTO owner VALUES (?)").run(identity);
    }
    db.exec(mode === "launch" || mode === "supervise" ? "BEGIN" : "BEGIN EXCLUSIVE");
    // BEGIN alone takes no read lock. Verify the launch under the lock.
    if (mode !== "start" && (!identity || !db.prepare("SELECT 1 FROM owner WHERE identity = ?").get(identity))) {
      throw Error("Lock identity mismatch");
    }
    return { [Symbol.dispose]() { db.close(); } };
  } catch (error) {
    db.close();
    throw error;
  }
}

function migrate(db: Database.Database): void {
  db.transaction(() => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS registry_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      deployment_id TEXT NOT NULL,
      team TEXT NOT NULL,
      event TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      pid INTEGER,
      status TEXT,
      summary TEXT,
      log_file TEXT,
      primer TEXT,
      agents TEXT,
      models TEXT,
      error TEXT,
      exit_code INTEGER,
      ticket_id TEXT,
      previous_ticket_id TEXT,
      actor TEXT,
      reason TEXT,
      provider TEXT,
      rating TEXT,
      objective TEXT,
      repo TEXT,
      repo_root TEXT,
      worktree_root TEXT,
      repository_slot TEXT,
      parent_deployment_id TEXT,
      builder_authority TEXT,
      treehouse_path TEXT,
      treehouse_lease_id TEXT,
      treehouse_lease_holder TEXT,
      branch_state TEXT,
      branch_base_sha TEXT,
      branch_head_sha TEXT,
      ticket_slot_id TEXT,
      repository_permit INTEGER,
      mode TEXT,
      fallback INTEGER DEFAULT 0,
      resumed_from_deployment_id TEXT,
      note TEXT,
      runtime TEXT,
      binary TEXT,
      effective_timeout_seconds INTEGER,
      rogue_one INTEGER DEFAULT 0,
      invocation_channel TEXT
    );
    CREATE TABLE IF NOT EXISTS tracked_launch_receipts (deployment_id TEXT PRIMARY KEY, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS deployments (
      deployment_id TEXT PRIMARY KEY,
      team TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unknown',
      started_at TEXT,
      completed_at TEXT,
      pid INTEGER,
      summary TEXT,
      log_file TEXT,
      primer TEXT,
      agents TEXT,
      models TEXT,
      ticket_id TEXT,
      objective TEXT,
      repo TEXT,
      repo_root TEXT,
      worktree_root TEXT,
      repository_slot TEXT,
      parent_deployment_id TEXT,
      builder_authority TEXT,
      treehouse_path TEXT,
      treehouse_lease_id TEXT,
      treehouse_lease_holder TEXT,
      branch_state TEXT,
      branch_base_sha TEXT,
      branch_head_sha TEXT,
      ticket_slot_id TEXT,
      repository_permit INTEGER,
      mode TEXT,
      provider TEXT,
      error TEXT,
      exit_code INTEGER,
      rating TEXT,
      fallback INTEGER DEFAULT 0,
      resumed_from_deployment_id TEXT,
      runtime TEXT,
      binary TEXT,
      effective_timeout_seconds INTEGER,
      rogue_one INTEGER DEFAULT 0,
      invocation_channel TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_deployment_id ON registry_events(deployment_id);
    CREATE INDEX IF NOT EXISTS idx_events_timestamp ON registry_events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_deployments_team ON deployments(team);
    CREATE INDEX IF NOT EXISTS idx_deployments_status ON deployments(status);
    CREATE INDEX IF NOT EXISTS idx_deployments_started_at ON deployments(started_at);
    CREATE INDEX IF NOT EXISTS idx_deployments_ticket_id ON deployments(ticket_id);
    CREATE TABLE IF NOT EXISTS deployment_launch_lifecycle (
      deployment_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (deployment_id, sequence)
    );
    CREATE TABLE IF NOT EXISTS deployment_process_releases (
      deployment_id TEXT PRIMARY KEY,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS review_authorization_claims (
      authorization_id TEXT PRIMARY KEY,
      deployment_id TEXT NOT NULL UNIQUE,
      ticket_id TEXT NOT NULL,
      branch TEXT NOT NULL,
      feature_sha TEXT NOT NULL,
      matrix_source TEXT NOT NULL,
      matrix_authority_sha256 TEXT NOT NULL,
      matrix_approval_evidence TEXT NOT NULL,
      claimed_at TEXT NOT NULL,
      active INTEGER NOT NULL CHECK (active IN (0, 1))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_review_claim_active_ticket_branch
      ON review_authorization_claims(ticket_id, branch) WHERE active = 1;
    CREATE TABLE IF NOT EXISTS workflow_snapshots (
      sha256 TEXT PRIMARY KEY,
      raw BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workflow_events (
      run_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      predecessor TEXT,
      sha256 TEXT NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (run_id, revision)
    );
    CREATE TRIGGER IF NOT EXISTS workflow_events_no_update BEFORE UPDATE ON workflow_events
      BEGIN SELECT RAISE(ABORT, 'workflow events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS workflow_events_no_delete BEFORE DELETE ON workflow_events
      BEGIN SELECT RAISE(ABORT, 'workflow events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS workflow_snapshots_no_update BEFORE UPDATE ON workflow_snapshots
      BEGIN SELECT RAISE(ABORT, 'workflow snapshots are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS workflow_snapshots_no_delete BEFORE DELETE ON workflow_snapshots
      BEGIN SELECT RAISE(ABORT, 'workflow snapshots are immutable'); END;
    CREATE TABLE IF NOT EXISTS auto_items (
      item_id TEXT PRIMARY KEY, active_slot INTEGER UNIQUE CHECK (active_slot IS NULL OR active_slot = 1),
      revision INTEGER NOT NULL, body TEXT NOT NULL, sha256 TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auto_events (
      item_id TEXT NOT NULL, revision INTEGER NOT NULL, predecessor TEXT, body TEXT NOT NULL, sha256 TEXT NOT NULL,
      PRIMARY KEY (item_id, revision)
    );
    CREATE TRIGGER IF NOT EXISTS auto_events_no_update BEFORE UPDATE ON auto_events
      BEGIN SELECT RAISE(ABORT, 'auto events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS auto_events_no_delete BEFORE DELETE ON auto_events
      BEGIN SELECT RAISE(ABORT, 'auto events are append-only'); END;
    CREATE TABLE IF NOT EXISTS auto_reasoning_cycles (
      cycle_id TEXT PRIMARY KEY, active_slot INTEGER UNIQUE CHECK(active_slot IS NULL OR active_slot=1),
      revision INTEGER NOT NULL, body TEXT NOT NULL, sha256 TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS auto_reasoning_session ON auto_reasoning_cycles(json_extract(body,'$.context.sessionId'));
    CREATE TABLE IF NOT EXISTS auto_reasoning_events (
      cycle_id TEXT NOT NULL, revision INTEGER NOT NULL, predecessor TEXT, body TEXT NOT NULL, sha256 TEXT NOT NULL,
      PRIMARY KEY(cycle_id, revision)
    );
    CREATE TRIGGER IF NOT EXISTS auto_reasoning_events_no_update BEFORE UPDATE ON auto_reasoning_events BEGIN SELECT RAISE(ABORT, 'auto reasoning events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS auto_reasoning_events_no_delete BEFORE DELETE ON auto_reasoning_events BEGIN SELECT RAISE(ABORT, 'auto reasoning events are append-only'); END;
    CREATE TABLE IF NOT EXISTS auto_shortlist_blobs (sha256 TEXT PRIMARY KEY, raw BLOB NOT NULL);
    CREATE TRIGGER IF NOT EXISTS auto_shortlist_blobs_no_update BEFORE UPDATE ON auto_shortlist_blobs BEGIN SELECT RAISE(ABORT, 'auto shortlist bytes are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS auto_shortlist_blobs_no_delete BEFORE DELETE ON auto_shortlist_blobs BEGIN SELECT RAISE(ABORT, 'auto shortlist bytes are immutable'); END;
    CREATE TABLE IF NOT EXISTS auto_shortlists (version TEXT PRIMARY KEY, cycle_id TEXT UNIQUE NOT NULL, sha256 TEXT NOT NULL, report_sha256 TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS auto_shortlists_no_update BEFORE UPDATE ON auto_shortlists BEGIN SELECT RAISE(ABORT, 'auto shortlists are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS auto_shortlists_no_delete BEFORE DELETE ON auto_shortlists BEGIN SELECT RAISE(ABORT, 'auto shortlists are immutable'); END;
    CREATE TABLE IF NOT EXISTS auto_shortlist_head (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version TEXT NOT NULL REFERENCES auto_shortlists(version));
    CREATE TABLE IF NOT EXISTS auto_choice_requests (
      request_id TEXT PRIMARY KEY, active_slot INTEGER UNIQUE CHECK(active_slot IS NULL OR active_slot=1),
      revision INTEGER NOT NULL, body TEXT NOT NULL, sha256 TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auto_choice_events (
      request_id TEXT NOT NULL, revision INTEGER NOT NULL, predecessor TEXT, body TEXT NOT NULL, sha256 TEXT NOT NULL,
      PRIMARY KEY(request_id, revision)
    );
    CREATE TRIGGER IF NOT EXISTS auto_choice_events_no_update BEFORE UPDATE ON auto_choice_events BEGIN SELECT RAISE(ABORT, 'auto choice events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS auto_choice_events_no_delete BEFORE DELETE ON auto_choice_events BEGIN SELECT RAISE(ABORT, 'auto choice events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS auto_items_reasoning_insert BEFORE INSERT ON auto_items WHEN NEW.active_slot=1 AND
      (EXISTS(SELECT 1 FROM auto_reasoning_cycles WHERE active_slot=1) OR EXISTS(SELECT 1 FROM auto_choice_requests WHERE active_slot=1))
      BEGIN SELECT RAISE(ABORT, 'auto global slot busy'); END;
    CREATE TRIGGER IF NOT EXISTS auto_items_reasoning_update BEFORE UPDATE ON auto_items WHEN NEW.active_slot=1 AND
      (EXISTS(SELECT 1 FROM auto_reasoning_cycles WHERE active_slot=1) OR EXISTS(SELECT 1 FROM auto_choice_requests WHERE active_slot=1))
      BEGIN SELECT RAISE(ABORT, 'auto global slot busy'); END;
    CREATE TRIGGER IF NOT EXISTS auto_reasoning_items_insert BEFORE INSERT ON auto_reasoning_cycles WHEN NEW.active_slot=1 AND EXISTS(SELECT 1 FROM auto_items WHERE active_slot=1)
      BEGIN SELECT RAISE(ABORT, 'auto global slot busy'); END;
    CREATE TRIGGER IF NOT EXISTS auto_reasoning_items_update BEFORE UPDATE ON auto_reasoning_cycles WHEN NEW.active_slot=1 AND EXISTS(SELECT 1 FROM auto_items WHERE active_slot=1)
      BEGIN SELECT RAISE(ABORT, 'auto global slot busy'); END;
    CREATE TABLE IF NOT EXISTS auto_draft_generations (
      item_id TEXT NOT NULL, generation INTEGER NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, sha256 TEXT NOT NULL,
      PRIMARY KEY(item_id,generation)
    );
    CREATE TABLE IF NOT EXISTS auto_draft_events (
      item_id TEXT NOT NULL, generation INTEGER NOT NULL, revision INTEGER NOT NULL, predecessor TEXT, body TEXT NOT NULL, sha256 TEXT NOT NULL,
      PRIMARY KEY(item_id,generation,revision)
    );
    CREATE TRIGGER IF NOT EXISTS auto_draft_events_no_update BEFORE UPDATE ON auto_draft_events BEGIN SELECT RAISE(ABORT, 'auto draft events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS auto_draft_events_no_delete BEFORE DELETE ON auto_draft_events BEGIN SELECT RAISE(ABORT, 'auto draft events are append-only'); END;
    CREATE TABLE IF NOT EXISTS auto_draft_snapshots (sha256 TEXT PRIMARY KEY, raw BLOB NOT NULL);
    CREATE TRIGGER IF NOT EXISTS auto_draft_snapshots_no_update BEFORE UPDATE ON auto_draft_snapshots BEGIN SELECT RAISE(ABORT, 'auto draft bytes are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS auto_draft_snapshots_no_delete BEFORE DELETE ON auto_draft_snapshots BEGIN SELECT RAISE(ABORT, 'auto draft bytes are immutable'); END;
    CREATE TABLE IF NOT EXISTS auto_draft_turns (
      item_id TEXT NOT NULL, generation INTEGER NOT NULL, turn INTEGER NOT NULL, phase TEXT NOT NULL, predecessor TEXT, body TEXT NOT NULL, sha256 TEXT NOT NULL,
      PRIMARY KEY(item_id,generation,turn,phase)
    );
    CREATE TRIGGER IF NOT EXISTS auto_draft_turns_no_update BEFORE UPDATE ON auto_draft_turns BEGIN SELECT RAISE(ABORT, 'auto draft turns are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS auto_draft_turns_no_delete BEFORE DELETE ON auto_draft_turns BEGIN SELECT RAISE(ABORT, 'auto draft turns are append-only'); END;
    CREATE TABLE IF NOT EXISTS auto_effect_claims (
      operation_id TEXT PRIMARY KEY, item_id TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auto_control (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auto_wake (singleton INTEGER PRIMARY KEY CHECK(singleton=1), at_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS auto_notice_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), sequence INTEGER NOT NULL, fingerprint TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS auto_notices (sequence INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS auto_control_events (revision INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS auto_control_events_no_update BEFORE UPDATE ON auto_control_events BEGIN SELECT RAISE(ABORT, 'auto controls are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS auto_control_events_no_delete BEFORE DELETE ON auto_control_events BEGIN SELECT RAISE(ABORT, 'auto controls are append-only'); END;
    CREATE TABLE IF NOT EXISTS document_snapshots (
      sha256 TEXT PRIMARY KEY, raw BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS document_auto_policy_events (
      domain TEXT NOT NULL, revision INTEGER NOT NULL, review_id TEXT NOT NULL, phase TEXT NOT NULL,
      predecessor TEXT, sha256 TEXT NOT NULL, body TEXT NOT NULL, decision_claim TEXT UNIQUE, interaction_claim TEXT UNIQUE, policy_claim TEXT UNIQUE,
      PRIMARY KEY (domain, revision), UNIQUE (domain, review_id, phase)
    );
    CREATE TABLE IF NOT EXISTS document_auto_policy_captures (
      domain TEXT NOT NULL, review_id TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (domain, review_id)
    );
    CREATE TRIGGER IF NOT EXISTS document_auto_policy_captures_no_update BEFORE UPDATE ON document_auto_policy_captures
      BEGIN SELECT RAISE(ABORT, 'native policy captures are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS document_auto_policy_captures_no_delete BEFORE DELETE ON document_auto_policy_captures
      BEGIN SELECT RAISE(ABORT, 'native policy captures are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS document_auto_policy_events_no_update BEFORE UPDATE ON document_auto_policy_events
      BEGIN SELECT RAISE(ABORT, 'native document policy events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS document_auto_policy_events_no_delete BEFORE DELETE ON document_auto_policy_events
      BEGIN SELECT RAISE(ABORT, 'native document policy events are append-only'); END;
    CREATE TABLE IF NOT EXISTS document_subjects (
      sha256 TEXT PRIMARY KEY, repo_key TEXT NOT NULL, ticket TEXT NOT NULL,
      package_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
      UNIQUE (repo_key, ticket, package_id, revision)
    );
    CREATE TABLE IF NOT EXISTS document_events (
      repo_key TEXT NOT NULL, ticket TEXT NOT NULL, revision INTEGER NOT NULL,
      predecessor TEXT, sha256 TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY (repo_key, ticket, revision)
    );
    CREATE TRIGGER IF NOT EXISTS document_snapshots_no_update BEFORE UPDATE ON document_snapshots
      BEGIN SELECT RAISE(ABORT, 'document snapshots are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS document_snapshots_no_delete BEFORE DELETE ON document_snapshots
      BEGIN SELECT RAISE(ABORT, 'document snapshots are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS document_subjects_no_update BEFORE UPDATE ON document_subjects
      BEGIN SELECT RAISE(ABORT, 'document subjects are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS document_subjects_no_delete BEFORE DELETE ON document_subjects
      BEGIN SELECT RAISE(ABORT, 'document subjects are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS document_events_no_update BEFORE UPDATE ON document_events
      BEGIN SELECT RAISE(ABORT, 'document events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS document_events_no_delete BEFORE DELETE ON document_events
      BEGIN SELECT RAISE(ABORT, 'document events are append-only'); END;
    CREATE TABLE IF NOT EXISTS evaluator_ratings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_deployment_id TEXT NOT NULL,
      evaluator_deployment_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      rating TEXT NOT NULL,
      summary TEXT,
      report_path TEXT,
      evidence_refs TEXT NOT NULL,
      findings TEXT,
      FOREIGN KEY (target_deployment_id) REFERENCES deployments(deployment_id),
      FOREIGN KEY (evaluator_deployment_id) REFERENCES deployments(deployment_id),
      UNIQUE(target_deployment_id, evaluator_deployment_id)
    );
    CREATE INDEX IF NOT EXISTS idx_evaluator_target ON evaluator_ratings(target_deployment_id);
    CREATE INDEX IF NOT EXISTS idx_evaluator_evaluator ON evaluator_ratings(evaluator_deployment_id);
    CREATE INDEX IF NOT EXISTS idx_evaluator_created_at ON evaluator_ratings(created_at);
    CREATE TABLE IF NOT EXISTS health_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      overall_score INTEGER NOT NULL,
      window_since TEXT NOT NULL,
      window_until TEXT NOT NULL,
      categories TEXT NOT NULL,
      findings_summary TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_health_timestamp ON health_snapshots(timestamp);
  `);

    addColumn(db, "registry_events", "previous_ticket_id", "TEXT");
    addColumn(db, "registry_events", "actor", "TEXT");
    addColumn(db, "registry_events", "reason", "TEXT");
    addColumn(db, "registry_events", "fallback", "INTEGER DEFAULT 0");
    addColumn(db, "registry_events", "resumed_from_deployment_id", "TEXT");
    addColumn(db, "registry_events", "note", "TEXT");
    addColumn(db, "registry_events", "runtime", "TEXT");
    addColumn(db, "registry_events", "binary", "TEXT");
    addColumn(db, "registry_events", "effective_timeout_seconds", "INTEGER");
    addColumn(db, "registry_events", "authority_timeout_seconds", "INTEGER");
    addColumn(db, "registry_events", "mode", "TEXT");
    addColumn(db, "registry_events", "repo_root", "TEXT");
    addColumn(db, "registry_events", "worktree_root", "TEXT");
    addColumn(db, "registry_events", "repository_slot", "TEXT");
    addCorrelationColumns(db, "registry_events");
    addColumn(db, "registry_events", "rogue_one", "INTEGER DEFAULT 0");
    addColumn(db, "registry_events", "invocation_channel", "TEXT");
    addColumn(db, "deployments", "fallback", "INTEGER DEFAULT 0");
    addColumn(db, "deployments", "resumed_from_deployment_id", "TEXT");
    addColumn(db, "deployments", "runtime", "TEXT");
    addColumn(db, "deployments", "binary", "TEXT");
    addColumn(db, "deployments", "effective_timeout_seconds", "INTEGER");
    addColumn(db, "deployments", "mode", "TEXT");
    addColumn(db, "deployments", "repo_root", "TEXT");
    addColumn(db, "deployments", "worktree_root", "TEXT");
    addColumn(db, "deployments", "repository_slot", "TEXT");
    addCorrelationColumns(db, "deployments");
    addColumn(db, "deployments", "rogue_one", "INTEGER DEFAULT 0");
    addColumn(db, "deployments", "invocation_channel", "TEXT");
    rebuildClosedRegistryEventConstraint(db);
    db.prepare("INSERT OR REPLACE INTO _meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  }).immediate();
}

/**
 * Schema v13 used a closed event CHECK that predates ticket association. Rebuild
 * only databases that still carry that constraint, preserving every column,
 * row id, user-defined index, and trigger from the installed schema.
 */
function rebuildClosedRegistryEventConstraint(db: Database.Database): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'registry_events'").get() as { sql?: string } | undefined;
  const sql = table?.sql;
  const closedEventCheck = /\s+CHECK\s*\(\s*event\s+IN\s*\([^)]*\)\s*\)/i;
  if (!sql || !closedEventCheck.test(sql) || /ticket-associated/i.test(sql)) return;

  const replacementTable = "registry_events_schema_v14";
  const createReplacement = sql
    .replace(
      /^(CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?:"registry_events"|`registry_events`|\[registry_events\]|registry_events)/i,
      `$1${replacementTable}`,
    )
    .replace(closedEventCheck, "");
  if (createReplacement === sql || !new RegExp(`^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${replacementTable}\\b`, "i").test(createReplacement)) {
    throw new Error("Unable to expand the registry_events event constraint");
  }

  const schemaObjects = db.prepare(`
    SELECT type, name, sql
    FROM sqlite_master
    WHERE tbl_name = 'registry_events' AND type IN ('index', 'trigger') AND sql IS NOT NULL
    ORDER BY type, name
  `).all() as Array<{ type: "index" | "trigger"; name: string; sql: string }>;
  const columns = (db.prepare("PRAGMA table_info(registry_events)").all() as Array<{ name: string }>).map((entry) => entry.name);
  const columnList = columns.map(quoteIdentifier).join(", ");

  db.exec(createReplacement);
  db.exec(`INSERT INTO ${quoteIdentifier(replacementTable)} (${columnList}) SELECT ${columnList} FROM registry_events`);
  db.exec("DROP TABLE registry_events");
  db.exec(`ALTER TABLE ${quoteIdentifier(replacementTable)} RENAME TO registry_events`);
  for (const object of schemaObjects) db.exec(object.sql);
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function addCorrelationColumns(db: Database.Database, table: string): void {
  for (const [column, type] of [
    ["review_checkout", "TEXT"],
    ["parent_deployment_id", "TEXT"], ["builder_authority", "TEXT"], ["treehouse_path", "TEXT"],
    ["treehouse_lease_id", "TEXT"], ["treehouse_lease_holder", "TEXT"], ["branch_state", "TEXT"],
    ["branch_base_sha", "TEXT"], ["branch_head_sha", "TEXT"], ["ticket_slot_id", "TEXT"], ["repository_permit", "INTEGER"],
    ["ticket_worktree_selection", "TEXT"], ["mode_capability_binding", "TEXT"],
  ] as const) addColumn(db, table, column, type);
}

function addColumn(db: Database.Database, table: string, column: string, type: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((entry) => entry.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
