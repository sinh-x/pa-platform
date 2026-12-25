import { isDeepStrictEqual } from "node:util";
import { DEPLOYMENT_TASK_STATUSES, type DeploymentTask } from "../deploy/task-snapshot.js";
import type { NativeEvent } from "./task-client.js";
import type { NativeSource } from "./tasks.js";

type NativeReaderRow = Pick<DeploymentTask, "id" | "text" | "status" | "dependencies" | "parentId" | "estimateSeconds">;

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
    rows: NativeReaderRow[];
  } | undefined;
}

function positiveInteger(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

export function nativeObservation(reader: NativeReader, event: NativeEvent, operation: string):
    (NativeSource & { restored: boolean }) | undefined {
  const first = structuredClone(reader.read(event.list));
  if (!first || first.version !== 1 || first.clean !== true || !reader.source || first.source !== reader.source ||
      first.generation !== event.list || first.list !== event.list || first.session !== event.session ||
      !Number.isSafeInteger(first.sequence) || first.sequence < 1 || !Array.isArray(first.rows) ||
      first.result?.success !== true || first.result.operation !== operation ||
      typeof first.result.restored !== "boolean" || event.resultId === undefined || !positiveInteger(event.resultId) ||
      first.result.id !== event.resultId) return;
  // A valid native list may violate PA admission rules, but malformed rows
  // cannot prove a difference. Check the row data before comparing either save.
  const rows = new Map<number, NativeReaderRow>();
  for (const row of first.rows) {
    if (!row || !positiveInteger(row.id) || rows.has(row.id) ||
        typeof row.text !== "string" || !row.text.trim() || !DEPLOYMENT_TASK_STATUSES.includes(row.status) ||
        !Array.isArray(row.dependencies) || !row.dependencies.every(positiveInteger) ||
        new Set(row.dependencies).size !== row.dependencies.length || row.dependencies.includes(row.id) ||
        (row.parentId !== undefined && (!positiveInteger(row.parentId) || row.parentId === row.id)) ||
        (row.estimateSeconds !== undefined && !positiveInteger(row.estimateSeconds))) return;
    rows.set(row.id, row);
  }
  return {
    restored: first.result.restored,
    resultId: first.result.id,
    stamp() {
      // The journal checks the stamp on both sides of the comparison under
      // its writer lock. A mutation even within one sequence invalidates it.
      if (!isDeepStrictEqual(first, reader.read(event.list))) throw Error();
      return { source: first.source, generation: first.generation, sequence: first.sequence, operation };
    },
    matches(snapshot) {
      if (snapshot.tasks.length !== first.rows.length) return false;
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
