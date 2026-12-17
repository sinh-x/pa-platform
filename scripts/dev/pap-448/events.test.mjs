import test from 'node:test';
import assert from 'node:assert/strict';
import { eventCounter } from './events.mjs';

const effect = { session: 'one', generation: 'A', resource: 'fixture', operation: 'read', event: 'effect' };

test('reloads and concurrent generations have independent counts', () => {
  const counter = eventCounter();
  const events = [effect, { ...effect, session: 'two', generation: 'B' },
    { ...effect, operation: 'reload1' }, { ...effect, operation: 'reload2' }];
  const expected = events.map(event => ({ ...event, count: 1 }));
  events.forEach(counter.observe);
  counter.verify(expected);
  counter.observe(effect);
  assert.throws(() => counter.verify(expected), assert.AssertionError);
});

test('missing, stale, and late effects cannot pass', () => {
  const counter = eventCounter();
  assert.throws(() => counter.verify([{ ...effect, count: 1 }]), assert.AssertionError);
  counter.verify([{ ...effect, count: 0 }]);
  counter.observe(effect);
  assert.throws(() => counter.verify([{ ...effect, count: 0 }]), assert.AssertionError);
  assert.throws(() => counter.verify([{ ...effect, generation: 'B', count: 0 }]), /unexpected event/);
  assert.throws(() => counter.observe({ ...effect, session: '' }), /missing event identity/);
});
