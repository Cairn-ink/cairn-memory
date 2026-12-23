import assert from 'node:assert/strict';
import test from 'node:test';
import { callTool } from '../core-local/wire-tools.mjs';

const scope = { owner: 'synthetic-owner', namespace: 'personal\0' };
const query = { query: 'synthetic', types: ['memory', 'card'], intent: 'current' };

for (const [name, method] of [['find_memory_candidates', 'findCandidates'], ['read_memory_context', 'readContext']]) {
  test(`${name} has three seconds, unless the caller sets a limit`, async () => {
    const seen = [];
    const service = { async [method](_readSet, { deadlineMs }) {
      seen.push(deadlineMs);
      throw Object.assign(new Error('synthetic'), { code: 'index_unavailable' });
    } };
    for (const args of [query, { ...query, deadlineMs: 1 }, { ...query, deadlineMs: 1000 }, { ...query, deadlineMs: 5000 }]) {
      await callTool(service, scope, {}, name, args);
    }
    assert.deepEqual(seen, [3000, 1, 1000, 5000]);
  });
}
