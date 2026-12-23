import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { serveStdio } from '../core-local/host.mjs';

const query = { query: 'synthetic', types: ['memory', 'card'], intent: 'current' };

for (const [name, method] of [['find_memory_candidates', 'findCandidates'], ['read_memory_context', 'readContext']]) {
  test(`${name} has three seconds, unless the caller sets a limit`, async () => {
    const seen = [], input = new PassThrough(), output = new PassThrough();
    const service = { async [method](_readSet, { deadlineMs }) {
      seen.push(deadlineMs);
      throw Object.assign(new Error('synthetic'), { code: 'index_unavailable' });
    } };
    const options = { owner: 'synthetic-owner', project: 'synthetic-project', database: '/synthetic/not-opened.sqlite' };
    const serving = serveStdio(input, output, options, { shared: { runtime: { service }, async authorize() {} } });
    for (const [id, limit] of [{}, { deadlineMs: 1 }, { deadlineMs: 1000 }, { deadlineMs: 5000 }].entries()) {
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { ...query, ...limit } } }) + '\n');
    }
    input.end();
    await serving;
    assert.deepEqual(seen, [3000, 1, 1000, 5000]);
  });
}
