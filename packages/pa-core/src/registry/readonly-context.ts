import { openReadonlyRegistryDatabase } from "./db.js";

export type RegistryRow = Record<string, unknown>;
type Connection = ReturnType<typeof openReadonlyRegistryDatabase>;

export function readDeploymentRow(db: Connection, id: string): RegistryRow | undefined {
  return db.prepare("SELECT * FROM deployments WHERE deployment_id = ?").get(id) as RegistryRow | undefined;
}

export function readDeploymentEventRows(db: Connection, id: string): RegistryRow[] {
  return db.prepare("SELECT * FROM registry_events WHERE deployment_id = ? ORDER BY id").all(id) as RegistryRow[];
}

/** Display verification needs only the current row and the original start, from
 * the same read transaction. Do not load custody or scan terminal events. */
export function queryReadonlyContextRows(id: string, timeoutMs: number) {
  const db = openReadonlyRegistryDatabase(true, timeoutMs);
  try {
    return db.transaction(() => ({
      row: readDeploymentRow(db, id),
      start: db.prepare("SELECT * FROM registry_events WHERE deployment_id = ? AND event = 'started' ORDER BY id LIMIT 1").get(id) as RegistryRow | undefined,
    }))();
  } finally { db.close(); }
}
