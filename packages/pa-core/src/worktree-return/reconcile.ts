import { getDataDir } from "../paths.js";
import { confirmOperatorAction } from "./operator.js";
import type { PreviewInput } from "./preview.js";
import { snapshot } from "./processor.js";
import { leaseKey, pending, readQueue, saveQueue } from "./queue.js";
import { withProcessorLock } from "./storage.js";

// A missing slot, a moved lease, or a still-present lease cannot prove
// release. Never turn an uncertain entry back into a retryable one.
export async function reconcile(key: string, load: () => PreviewInput, terminal?: Parameters<typeof confirmOperatorAction>[2]) {
  const data = getDataDir();
  const shown = readQueue(data).find(e => leaseKey(e) === key && pending(e));
  if (!shown) return "missing";
  const verify = async () => {
    const view = await snapshot(load);
    if (view.repoKey !== shown.repo || !view.pool.some(s => s.path === shown.path)
      || view.pool.some(s => s.leaseId === shown.lease)) throw new Error();
  };
  await verify();
  if (!await confirmOperatorAction("Record release of the absent original lease for " + shown.repo + " " + shown.ticket
    + ", operation " + shown.operation + ". No return will be submitted.", key, terminal)) return "cancelled";
  return withProcessorLock(data, async () => {
    const rows = readQueue(data);
    const row = rows.find(e => leaseKey(e) === key);
    if (!row || !pending(row) || row.operation !== shown.operation) throw new Error();
    await verify();
    row.state = "released";
    row.reason = "Original lease absent on operator readback";
    saveQueue(data, rows);
    return "released";
  });
}
