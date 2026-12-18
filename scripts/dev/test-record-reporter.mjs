// Use with node --test --test-concurrency=1. A case may be defined in an
// imported helper, so use the outer file dequeue for ownership.
import { tap } from 'node:test/reporters';
import { relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { projectCase } from './local-test-reporter.mjs';

const line = record => JSON.stringify(record) + '\n';
export default async function* record(source) {
  // NODE_OPTIONS also reaches the concurrent root and Pi script stages.
  if (!process.execArgv.includes('--test-concurrency=1')) {
    yield* tap(source);
    return;
  }
  let current;
  function finish() {
    const { file, durationMs, caseMs, counts, outcome } = current;
    if (!Number.isFinite(durationMs) || current.summary === undefined) throw new Error('Incomplete test events: ' + file);
    return line({ event: 'file-end', file, durationMs, caseMs, unattributedMs: durationMs - caseMs, counts, outcome });
  }
  for await (const event of source) {
    const { type, data } = event;
    if (type === 'test:dequeue' && data.nesting === 0 && data.file && resolve(data.name) === data.file) {
      if (current) yield finish();
      const file = relative(process.cwd(), data.file);
      current = { file, outputBytes: 0, ordinal: 0, caseMs: 0, outcome: 'failed',
        counts: { passed: 0, failed: 0, skipped: 0, cancelled: 0, todo: 0 } };
      yield line({ event: 'file-start', file });
    }
    if (!current) continue;
    // Never relay raw fixture output. Flag excessive output even when Node
    // delivers it through the reporter rather than the parent's pipes.
    if (type === 'test:stdout' || type === 'test:stderr') {
      const previous = current.outputBytes;
      current.outputBytes += Buffer.byteLength(data.message);
      if (previous <= 1024 * 1024 && current.outputBytes > 1024 * 1024) {
        yield line({ event: 'output-dropped', file: current.file });
      }
    }
    if (type === 'test:summary' && data.file) {
      current.summary = data.success;
    }
    if (type === 'test:complete' && data.nesting === 0 && data.file && resolve(data.name) === data.file) {
      current.durationMs = data.details.duration_ms;
      current.outcome = current.summary && data.details.passed ? 'completed' : 'failed';
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const result = projectCase(event, ++current.ordinal);
    if (data.details?.type !== 'suite') current.counts[result.outcome]++;
    if (data.nesting === 0) {
      current.caseMs += result.durationMs;
      yield line({ ...result, file: current.file, source: data.file && relative(process.cwd(), data.file) });
    }
  }
  if (current) yield finish();
}

export function slowest(records, event) {
  return records.filter(row => row.event === event).sort((a, b) => b.durationMs - a.durationMs).slice(0, 20);
}

export function manifest(records) {
  const rows = new Map();
  for (const { event, file, stage, outcome, counts } of records) {
    if (!['file-end', 'stage-end'].includes(event)) continue;
    const key = file ?? stage;
    if (!key || rows.has(key)) throw new Error('Missing or duplicate entry: ' + key);
    const row = { outcome };
    if (file) {
      for (const name of ['passed', 'failed', 'skipped', 'cancelled', 'todo']) {
        if (!Number.isSafeInteger(counts?.[name])) throw new Error('Missing counts: ' + key);
        row[name] = counts[name];
      }
    }
    rows.set(key, row);
  }
  if (!rows.size) throw new Error('Empty manifest');
  return Object.fromEntries([...rows].sort(([a], [b]) => a.localeCompare(b)));
}

export function compare(reference, candidate) {
  const left = manifest(reference), right = manifest(candidate);
  const differences = [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter(key => left[key]?.outcome !== 'completed' || JSON.stringify(left[key]) !== JSON.stringify(right[key]));
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return { differences, reference: digest(left), candidate: digest(right) };
}
