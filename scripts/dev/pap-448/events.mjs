import assert from 'node:assert/strict';

// Supply opaque test IDs only. Keep the observer alive through child settlement.
export function eventCounter() {
  const counts = new Map();
  function key({ session, generation, resource, operation, event }) {
    const fields = [session, generation, resource, operation, event];
    assert.ok(fields.every(value => typeof value === 'string' && value.trim()), 'missing event identity');
    return JSON.stringify(fields);
  }
  return {
    observe(identity) {
      const id = key(identity);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    },
    verify(expected) {
      const wanted = new Map();
      for (const { count, ...identity } of expected) {
        const id = key(identity);
        assert.ok(Number.isSafeInteger(count) && count >= 0 && !wanted.has(id), id);
        wanted.set(id, count);
      }
      for (const [id, count] of wanted) assert.equal(counts.get(id) ?? 0, count, id);
      for (const id of counts.keys()) assert.ok(wanted.has(id), 'unexpected event ' + id);
    },
  };
}
