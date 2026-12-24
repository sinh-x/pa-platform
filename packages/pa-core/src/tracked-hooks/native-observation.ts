import { isDeepStrictEqual } from "node:util";
import type { DeploymentTask } from "../deploy/task-snapshot.js";
import type { NativeEvent } from "./task-client.js";
import type { NativeSource } from "./tasks.js";

// Installed by the supervisor owner only. The callback cannot supply a
// reader, choose a directory or attest to its own ordering.
export interface NativeReader {
  readonly source: string;
  read(list: string): {
    version: 1;
    source: string;
    generation: string;
    list: string;
    session: string;
    sequence: number;
    clean: boolean;
    result?: { operation: string; id: number; success: true; restored: boolean };
    rows: Pick<DeploymentTask, "id" | "text" | "status" | "dependencies" | "parentId" | "estimateSeconds">[];
  } | undefined;
}

export function nativeObservation(reader: NativeReader, event: NativeEvent, operation: string):
    (NativeSource & { restored: boolean }) | undefined {
  const first = structuredClone(reader.read(event.list));
  if (!first || first.version !== 1 || first.clean !== true || !reader.source || first.source !== reader.source ||
      first.generation !== event.list || first.list !== event.list || first.session !== event.session ||
      !Number.isSafeInteger(first.sequence) || first.sequence < 1 || !Array.isArray(first.rows) ||
      first.result?.success !== true || first.result.operation !== operation ||
      typeof first.result.restored !== "boolean" || !Number.isSafeInteger(event.resultId) ||
      first.result.id !== event.resultId) return;
  return {
    restored: first.result.restored,
    stamp() {
      // The journal checks the stamp on both sides of the comparison under
      // its writer lock. A mutation even within one sequence invalidates it.
      if (!isDeepStrictEqual(first, reader.read(event.list))) throw Error();
      return { source: first.source, generation: first.generation, sequence: first.sequence, operation };
    },
    matches(snapshot) {
      if (snapshot.tasks.length !== first.rows.length) return false;
      const rows = new Map(first.rows.map(row => [row.id, row]));
      return snapshot.tasks.every(task => {
        const row = rows.get(task.id);
        // PA cancellation retains the native row and its last open state.
        return row && row.text === task.text && row.parentId === task.parentId &&
          row.estimateSeconds === task.estimateSeconds && isDeepStrictEqual(row.dependencies, task.dependencies) &&
          (task.status === "cancelled" ? row.status === "pending" || row.status === "in_progress" : row.status === task.status);
      });
    },
  };
}
