import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LookupAttempt, LookupDecision, RegistrationBinding, TrackedFixtureProvider } from "../deploy/tracked-operation.js";

export function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

/** Independent observer: effects are counted where the data is actually read,
 * not when PA selects, reserves or receives an answer. */
export function fixtureProvider(dir: string) {
  const file = join(dir, "live.txt"), trace = join(dir, "effects.jsonl");
  writeFileSync(file, "A"); writeFileSync(trace, "");
  const installed = new Map<string, { pin: string; count: number }>();
  const excluded = new Set<string>();
  let time = 1_000;
  const events = () => readFileSync(trace, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { id: string; attempt: string; value: string });
  const grants: LookupAttempt[] = [];
  const controls = {
    eligible: true, native: true, codex: false, member: true, loseRegistration: false, loseReply: false, proveExclusion: false,
    beforeAccess: (_attempt: LookupAttempt) => Promise.resolve(),
    beforeDecision: (_attempt: LookupAttempt) => Promise.resolve(),
    answer: (decision: LookupDecision): LookupDecision | undefined => decision,
  };
  const provider: TrackedFixtureProvider = {
    identity: "independent-p4-fixture",
    eligible: () => controls.eligible,
    registration: binding => installed.get(binding.key) ?? "absent",
    async install(binding, activate) {
      activate(() => installed.set(binding.key, { pin: binding.pin, count: (installed.get(binding.key)?.count ?? 0) + 1 }));
      if (controls.loseRegistration) throw Error("lost fixture acknowledgement");
    },
    member: a => controls.member && a.caller === "fixture-caller",
    nativeAllow: () => controls.native,
    codexVerified: () => controls.codex,
    knownOperation: id => grants.some(attempt => attempt.id === id) || events().some(event => event.id === id) ? "known" : "absent",
    async decision(attempt) {
      grants.push(attempt);
      const decision = { allow: true as const, attempt: attempt.attempt, request: attempt.request, expiresAt: time + 20 };
      await controls.beforeDecision(attempt);
      return controls.answer(decision);
    },
    async perform(attempt, access) {
      await controls.beforeAccess(attempt);
      if (excluded.has(attempt.attempt)) throw Error("old attempt excluded");
      const value = access(() => {
        const value = readFileSync(file, "utf8");
        appendFileSync(trace, JSON.stringify({ id: attempt.id, attempt: attempt.attempt, value }) + "\n");
        return value;
      });
      if (controls.loseReply) throw Error("lost fixture result");
      return value;
    },
    async outcome(attempt, cancel) {
      const { request } = attempt;
      if (events().some(event => event.attempt === attempt.attempt)) return { attempt: attempt.attempt, request, status: "completed" };
      if (cancel && controls.proveExclusion) excluded.add(attempt.attempt);
      if (excluded.has(attempt.attempt)) return { attempt: attempt.attempt, request, status: "excluded" };
    },
  };
  return { provider, controls, grants, events, registrations: () => [...installed.values()], advance(ms: number) { time += ms; }, now: () => time,
    value: (text: string) => writeFileSync(file, text), replaceRegistration(binding: RegistrationBinding, pin: string, count: number) { installed.set(binding.key, { pin, count }); } };
}

export const request = (id: string) => ({ id, alias: "lookup" as const, caller: "fixture-caller", key: "known-fixture" });
