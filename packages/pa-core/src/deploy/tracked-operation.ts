import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { createLifecycleStore, lifecycleTransaction, requireLifecycle } from "./tracked-lifecycle/store.js";
import { sha } from "./tracked-selection/source.js";
import type { CompactSelection } from "./tracked-selection/index.js";

export type SelectedRegistration = CompactSelection["record"]["release"]["registrations"][number];
export type InertSessionIdentity = Readonly<{ deploymentId: string; sessionId: string; selection: CompactSelection["record"] }>;
export type RegistrationBinding = Readonly<{ key: string; pin: string; session: InertSessionIdentity; selected: SelectedRegistration }>;
export type RegistrationProof = Readonly<{ pin: string; count: number }>;
export type FixtureLookup = Readonly<{ id: string; alias: "lookup" | "fixture.lookup"; key: string; caller: string }>;
export type LookupAttempt = Readonly<{ id: string; attempt: string; request: string; caller: string; key: string; registration: RegistrationBinding }>;
export type LookupDecision = Readonly<{ allow: true; attempt: string; request: string; expiresAt: number }>;
export type LookupOutcome = Readonly<{ attempt: string; request: string; status: "completed" | "excluded" }>;
export type LookupResult = Readonly<{ status: "denied" | "held" | "completed" } | { status: "performed"; value: string }>;

/** Trusted, PA-injected inert owner. None of these callbacks may delegate to a
 * native command. The provider must keep its own durable occurrence evidence
 * and execute the fixture read only inside `access`, synchronously. Exclusion
 * attests both no committed effect and irrevocable exclusion of that attempt,
 * not a counter snapshot; an unknown outcome must be returned as undefined. */
export interface TrackedFixtureProvider {
  /** Stable authenticated identity of the injected owner, not a reported tool name. */
  readonly identity: string;
  eligible(binding: RegistrationBinding): boolean;
  install(binding: RegistrationBinding, activate: (effect: () => void) => void): Promise<void>;
  registration(binding: RegistrationBinding): RegistrationProof | "absent" | undefined;
  member(attempt: LookupAttempt): boolean;
  nativeAllow(attempt: LookupAttempt): boolean;
  codexVerified?(attempt: LookupAttempt): boolean;
  /** Independently tracks logical IDs issued by this provider; undefined is unknown. */
  knownOperation(id: string): "known" | "absent" | undefined;
  decision(attempt: LookupAttempt): Promise<LookupDecision | undefined>;
  perform(attempt: LookupAttempt, access: (effect: () => string) => string): Promise<string>;
  outcome(attempt: LookupAttempt, cancel: boolean): Promise<LookupOutcome | undefined>;
}

type Store = Readonly<{ path: string; identity: string }>;
const schema = "pa-inert-operation/v1";

/** Once per independent authority, never once per launch or retry. The owning
 * authority retains the returned identity separately from request parameters. */
export function initializeTrackedOperationStore(path: string, owner: string): Store {
  requireLifecycle(field(owner, 128));
  const identity = createLifecycleStore(path, db => {
    db.exec(`
    CREATE TABLE version (name TEXT NOT NULL, owner TEXT NOT NULL);
    CREATE TABLE registrations (key TEXT PRIMARY KEY, pin TEXT NOT NULL);
    CREATE TABLE operations (id TEXT PRIMARY KEY, request TEXT NOT NULL, attempt TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK(state IN ('pending','consumed','cancelled','completed','excluded')));
    `);
    db.prepare("INSERT INTO version VALUES (?, ?)").run(schema, sha(owner));
  });
  return Object.freeze({ path, identity });
}

type OperationRow = { request: string; attempt: string; state: "pending" | "consumed" | "cancelled" | "completed" | "excluded" };
const held = Object.freeze({ status: "held" } as const);
const denied = Object.freeze({ status: "denied" } as const);
const completed = Object.freeze({ status: "completed" } as const);
const field = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);

async function bounded<T>(wait: number, task: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("fixture timeout")), wait); }), Promise.resolve().then(task)]);
  } finally { clearTimeout(timer); }
}

/** PA serializes reservations independently of the provider. The owner may
 * recover effects only through independent original-provider evidence. No raw
 * request, credential, decision, backend value or error enters the journal. */
export function trackedOperationOwner(store: Store, provider: TrackedFixtureProvider, options: { now?: () => number; timeoutMs?: number } = {}) {
  const { path, identity } = store;
  const owner = provider.identity;
  requireLifecycle(field(owner, 128));
  const now = options.now ?? Date.now;
  const timeout = options.timeoutMs ?? 2000;
  requireLifecycle(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2000);
  const access = <T>(fn: (db: Database.Database) => T) => lifecycleTransaction(path, identity, db => {
    const versions = db.prepare("SELECT name, owner FROM version").all() as { name: string; owner: string }[];
    requireLifecycle(versions.length === 1 && versions[0]!.name === schema && versions[0]!.owner === sha(owner) && provider.identity === owner);
    return fn(db);
  });
  const operation = (db: Database.Database, id: string) => db.prepare("SELECT request, attempt, state FROM operations WHERE id = ?").get(id) as OperationRow | undefined;
  // The launch receipt binds the authority independently of its own journal.
  // Reopen and authenticate that journal before attaching a restored owner.
  const authorityPin = () => access(() => sha(JSON.stringify([schema, owner, path, identity])));
  return Object.freeze({ authorityPin, bind(session: InertSessionIdentity, verifyRole: () => void) {
    const record = session.selection;
    const selected = record.release.registrations;
    function binding(adapter: string): RegistrationBinding {
      verifyRole();
      const matches = selected.filter(item => item.adapter === adapter);
      requireLifecycle(matches.length === 1 && !!record.release.closure);
      const duties = selected.flatMap(item => item.duties);
      requireLifecycle(matches[0]!.duties.every(duty => duties.filter(item => item.id === duty.id).length === 1 &&
        (!duty.dependency || duties.filter(item => item.id === duty.dependency).length === 1)));
      const pinned = { session, selected: matches[0]! };
      const bound = Object.freeze({ ...pinned, key: sha(JSON.stringify([session.deploymentId, session.sessionId, adapter])), pin: sha(JSON.stringify([owner, pinned])) });
      requireLifecycle(provider.eligible(bound));
      return bound;
    }
    function observed(bound: RegistrationBinding) {
      const proof = provider.registration(bound);
      return !!proof && proof !== "absent" && proof.pin === bound.pin && proof.count === 1;
    }
    function active(bound: RegistrationBinding) {
      return access(db => db.prepare("SELECT pin FROM registrations WHERE key = ?").pluck().get(bound.key)) === bound.pin && observed(bound);
    }
    function lookup(input: FixtureLookup) {
      requireLifecycle(input && typeof input === "object");
      const keys = ["id", "key", "caller", "alias"] as const;
      const fields = Object.getOwnPropertyDescriptors(input);
      requireLifecycle(Reflect.ownKeys(fields).length === keys.length && keys.every(key => fields[key] && "value" in fields[key]));
      const [id, key, caller, alias] = keys.map(name => fields[name].value as string) as [string, string, string, string];
      requireLifecycle(field(id, 128) && field(key, 128) && field(caller, 128) && (alias === "lookup" || alias === "fixture.lookup"));
      const dutyId = `${record.intent.host}.tool-check`;
      const probable = selected.filter(group => group.duties.some(duty => duty.id === dutyId && duty.provider === "shared.tool-check"));
      requireLifecycle(probable.length === 1);
      const registration = binding(probable[0]!.adapter);
      // Both aliases are the same lookup; no alias can bypass its authority.
      const request = sha(JSON.stringify([schema, "lookup", id, key, caller, registration.pin]));
      return { registration, request, id, caller, key };
    }
    function allowed(attempt: LookupAttempt) {
      verifyRole();
      return provider.eligible(attempt.registration) && provider.member(attempt) && provider.nativeAllow(attempt) &&
        (record.intent.host !== "codex" || provider.codexVerified?.(attempt) === true);
    }
    return Object.freeze({
      async register(adapter: string): Promise<boolean> {
        let live = true;
        try {
          const bound = binding(adapter);
          const result = access(db => {
            const pin = db.prepare("SELECT pin FROM registrations WHERE key = ?").pluck().get(bound.key);
            if (pin !== undefined) return pin === bound.pin ? "reconcile" : "conflict";
            // A pre-existing unowned effect isn't a reservation or permission.
            requireLifecycle(provider.registration(bound) === "absent");
            db.prepare("INSERT INTO registrations VALUES (?, ?)").run(bound.key, bound.pin);
            return "install";
          });
          if (result === "conflict") return false;
          if (result === "install") {
            requireLifecycle(binding(adapter).pin === bound.pin);
            let used = false;
            const deadline = performance.now() + timeout;
            try {
              await bounded(timeout, () => provider.install(bound, effect => access(db => {
                requireLifecycle(live && !used && binding(adapter).pin === bound.pin && provider.registration(bound) === "absent" &&
                  db.prepare("SELECT pin FROM registrations WHERE key = ?").pluck().get(bound.key) === bound.pin && performance.now() < deadline);
                used = true;
                effect();
              })));
            } catch { /* No replay; inspect the original registration. */ }
            finally { live = false; }
          }
          return binding(adapter).pin === bound.pin && observed(bound);
        } catch { return false; }
      },
      async lookup(input: FixtureLookup): Promise<LookupResult> {
        let live = true;
        let reserved = false;
        try {
          const base = lookup(input);
          const attempt: LookupAttempt = Object.freeze({ ...base, attempt: randomUUID() });
          if (!active(attempt.registration) || !allowed(attempt)) return denied;
          const id = sha(attempt.id);
          const reservation = access(db => {
            const row = operation(db, id);
            if (row) {
              if (row.request !== attempt.request) return "conflict";
              if (row.state !== "excluded") return row.state;
              requireLifecycle(db.prepare("UPDATE operations SET attempt = ?, state = 'pending' WHERE id = ? AND state = 'excluded'").run(attempt.attempt, id).changes === 1);
            } else {
              if (provider.knownOperation(attempt.id) !== "absent") return "unknown";
              db.prepare("INSERT INTO operations VALUES (?, ?, ?, 'pending')").run(id, attempt.request, attempt.attempt);
            }
            return "new";
          });
          if (reservation !== "new") return reservation === "conflict" ? denied : reservation === "completed" ? completed : held;
          reserved = true;
          const deadline = performance.now() + timeout;
          const decision = await bounded(timeout, () => provider.decision(attempt));
          if (!decision) return denied;
          const { allow, request, expiresAt, attempt: decisionAttempt } = decision;
          const valid = () => {
            const time = now();
            return live && performance.now() < deadline && allow === true && request === attempt.request && decisionAttempt === attempt.attempt &&
              Number.isSafeInteger(expiresAt) && Number.isSafeInteger(time) && time < expiresAt && expiresAt - time <= timeout;
          };
          if (!valid() || !allowed(attempt)) return denied;
          let performed: { value: string } | undefined;
          const answer = await bounded(timeout, () => provider.perform(attempt, effect => {
            requireLifecycle(valid() && active(attempt.registration));
            access(db => {
              requireLifecycle(allowed(attempt) && valid());
              requireLifecycle(db.prepare("UPDATE operations SET state = 'consumed' WHERE id = ? AND request = ? AND attempt = ? AND state = 'pending'")
                .run(id, attempt.request, attempt.attempt).changes === 1);
            });
            // The consumed claim is durable even if the next transaction
            // aborts. Hold exclusion through the synchronous effect, so a
            // different process cannot cancel between the final check and read.
            const value = access(db => {
              const row = operation(db, id);
              requireLifecycle(row?.attempt === attempt.attempt && row.state === "consumed" && row.request === attempt.request &&
                db.prepare("SELECT pin FROM registrations WHERE key = ?").pluck().get(attempt.registration.key) === attempt.registration.pin &&
                observed(attempt.registration) && allowed(attempt) && valid());
              return effect();
            });
            performed = { value };
            return value;
          }));
          if (!performed || performed.value !== answer || typeof answer !== "string" || !valid() || !allowed(attempt)) return held;
          const proof = await bounded(timeout, () => provider.outcome(attempt, false));
          if (proof?.status !== "completed" || proof.attempt !== attempt.attempt || proof.request !== attempt.request || !valid() || !allowed(attempt)) return held;
          const committed = access(db => db.prepare("UPDATE operations SET state = 'completed' WHERE id = ? AND attempt = ? AND state = 'consumed'").run(id, attempt.attempt).changes === 1);
          return committed ? { status: "performed", value: answer } : held;
        } catch { return reserved ? held : denied; }
        finally { live = false; }
      },
      async reconcile(input: FixtureLookup, cancel = false): Promise<"excluded" | "completed" | "held" | "denied"> {
        try {
          const base = lookup(input);
          const id = sha(base.id);
          const row = access(db => {
            const row = operation(db, id);
            if (row?.request !== base.request || !provider.member(Object.freeze({ ...base, attempt: row.attempt }))) return;
            if (cancel && (row.state === "pending" || row.state === "consumed")) {
              db.prepare("UPDATE operations SET state = 'cancelled' WHERE id = ? AND attempt = ?").run(id, row.attempt);
            }
            return row;
          });
          if (!row) return "denied";
          if (row.state === "completed" || row.state === "excluded") return row.state;
          const attempt = Object.freeze({ ...base, attempt: row.attempt });
          const proof = await bounded(timeout, () => provider.outcome(attempt, cancel));
          if (!proof || proof.attempt !== attempt.attempt || proof.request !== attempt.request ||
              (proof.status !== "completed" && proof.status !== "excluded")) return "held";
          if (proof.status === "completed" && row.state === "pending") return "held";
          const updated = access(db => db.prepare("UPDATE operations SET state = ? WHERE id = ? AND attempt = ? AND state IN ('pending','consumed','cancelled')")
            .run(proof.status, id, attempt.attempt).changes === 1);
          return updated ? proof.status : "held";
        } catch { return "held"; }
      },
    });
  } });
}

export type TrackedOperationOwner = ReturnType<typeof trackedOperationOwner>;
export type TrackedOperationSession = ReturnType<TrackedOperationOwner["bind"]>;
