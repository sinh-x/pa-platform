// A private transport for node:test events; no native runtime or TAP parsing.
import type { TestEvent } from 'node:test/reporters';

export default async function* report(events: AsyncIterable<TestEvent>) {
  for await (const event of events) {
    const { type, data } = event;
    if (type === 'test:pass' || type === 'test:fail') {
      yield JSON.stringify({ type, file: data.file, name: data.name, skip: !!data.skip, todo: !!data.todo }) + '\n';
    } else if (type === 'test:summary' && !data.file) {
      yield JSON.stringify({ type, success: data.success, counts: data.counts }) + '\n';
    } else if (type === 'test:diagnostic' && data.message.startsWith('PAP-466 metric ')) {
      yield JSON.stringify({ type, message: data.message }) + '\n';
    }
  }
}
