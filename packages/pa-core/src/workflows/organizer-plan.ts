import { array, integer, literal, object, reject, text, unique } from "./contracts.js";

const label = /^[a-z0-9][a-z0-9-]{0,63}$/;
const entry = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const moduleName = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export type OrganizerWorkerEffect =
  | { readonly kind: "move-file/v1"; readonly source: string; readonly destination: string }
  | { readonly kind: "typescript-barrel/v1"; readonly modules: readonly string[] };
export interface OrganizerPhase {
  readonly id: string;
  readonly scope: string;
  readonly dependsOn: readonly string[];
  readonly effect: OrganizerWorkerEffect;
}
export interface OrganizerMove {
  readonly id: string;
  readonly sourceScope: string;
  readonly source: string;
  readonly destinationScope: string;
  readonly destination: string;
  readonly dependsOn: readonly string[];
}
export interface OrganizerPlan {
  readonly schemaVersion: "pa-organizer-plan/v1";
  readonly phases: readonly OrganizerPhase[];
  readonly moves: readonly OrganizerMove[];
  readonly integrationId: string;
  readonly repairCap: number;
}

function parseEffect(value: unknown): OrganizerWorkerEffect {
  if ((value as { kind?: unknown } | null)?.kind === "move-file/v1") {
    const row = object(value, ["kind", "source", "destination"]);
    const source = text(row.source, entry), destination = text(row.destination, entry);
    if (source === destination) reject();
    return Object.freeze({ kind: "move-file/v1", source, destination });
  }
  const row = object(value, ["kind", "modules"]);
  const modules = array(row.modules, item => text(item, moduleName), 128);
  const lowered = unique(modules.map(module => module.toLowerCase()));
  if (!modules.length || lowered.includes("index")) reject();
  return Object.freeze({ kind: literal(row.kind, "typescript-barrel/v1"), modules: Object.freeze(modules.sort()) });
}

/** Part of the exact review subject. The optional section does not select a
 * runtime, manufacture approval, or expand any approved write directory. */
export function parseOrganizerPlan(value: unknown, directories: readonly string[]): OrganizerPlan {
  const row = object(value, ["schemaVersion", "phases", "moves", "integrationId"], ["repairCap"]);
  const steps = new Set<string>();
  function step(id: unknown, dependencies: unknown) {
    const name = text(id, label), dependsOn = unique(array(dependencies, item => text(item, label), 32));
    if (steps.has(name) || dependsOn.some(parent => !steps.has(parent))) reject();
    steps.add(name);
    return { id: name, dependsOn: Object.freeze(dependsOn) };
  }
  function scope(value: unknown) {
    const name = text(value, label);
    if (!directories.includes(name)) reject(); // Whole top-level directory in v1.
    return name;
  }
  const phases = array(row.phases, input => {
    const phase = object(input, ["id", "scope", "dependsOn", "effect"]);
    return Object.freeze({ ...step(phase.id, phase.dependsOn), scope: scope(phase.scope), effect: parseEffect(phase.effect) });
  }, 32);
  const moves = array(row.moves, input => {
    const move = object(input, ["id", "sourceScope", "source", "destinationScope", "destination", "dependsOn"]);
    const sourceScope = scope(move.sourceScope), destinationScope = scope(move.destinationScope);
    if (sourceScope === destinationScope) reject();
    return Object.freeze({ ...step(move.id, move.dependsOn), sourceScope, destinationScope,
      source: text(move.source, entry), destination: text(move.destination, entry) });
  }, 16);
  const integrationId = text(row.integrationId, label);
  if (!phases.length || steps.has(integrationId)) reject();
  return Object.freeze({ schemaVersion: literal(row.schemaVersion, "pa-organizer-plan/v1"), phases: Object.freeze(phases), moves: Object.freeze(moves), integrationId,
    repairCap: row.repairCap === undefined ? 0 : integer(row.repairCap, 0, 3) });
}
