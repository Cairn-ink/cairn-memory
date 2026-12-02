import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { openMemoryCore } from '../../../core/contract.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { createLocalSharedRuntime } from '../local-shared-runtime.mjs';
import { createCairnServer, startContextMaintenance } from '../server.mjs';
import { connect, ns, ok } from './local-shared-support.mjs';

for (const shared of [false, true]) test(`${shared ? 'shared' : 'stdio'} recall tool enables model degradation`, async t => {
  const workspace = createTestWorkspace(t);
  const path = join(workspace.path, 'memory.sqlite');
  const core = openMemoryCore({ path, raw: false });
  const content = 'Cobalt telescope uses a soft case.';
  const { memory } = ok(core.admit({ namespace: ns, memory: { content, kind: 'fact' },
    receipts: [{ client: 'synthetic', sessionId: 'fixture', eventId: 'source', role: 'user', excerpt: content }] }));
  core.close();
  const options = { path, namespace: ns, raw: false, contextRead: false, model: {
    contextWindow: 8192, countTokens: () => 1,
    select() { throw Error('synthetic provider failure'); },
    rank() { assert.fail('rank followed a failed select'); },
  } };
  let client;
  if (shared) {
    const host = createLocalSharedRuntime(options, { strict: true });
    workspace.defer(() => host.close());
    ({ client } = await connect(t, host));
  } else {
    const server = createCairnServer(options);
    workspace.defer(() => server.close());
    client = new Client({ name: 'synthetic-degradation', version: '1' });
    workspace.defer(() => client.close());
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.connect(left);
    await client.connect(right);
  }
  const response = await client.callTool({ name: 'recall_memory', arguments: { query: 'cobalt telescope' } });
  assert.equal(response.isError, false, JSON.stringify(response));
  const value = ok(JSON.parse(response.content[0].text));
  assert.equal(value.degraded, 'model_unavailable');
  assert.deepEqual(value.memories.map(item => item.memory.id), [memory.id]);
});

for (const host of [false, true]) test(`${host ? 'shared' : 'stdio'} maintenance logs exactly one reason per consolidation refusal`, async t => {
  const timers = [], lines = [];
  t.mock.method(globalThis, 'setTimeout', (tick, ms) => {
    assert.equal(ms, 1000);
    timers.push(tick);
    return { unref() {} };
  });
  t.mock.method(process.stderr, 'write', text => { lines.push(text); return true; });
  const refused = { ok: true, value: { state: 'refused', reason: 'consolidation_failed', sample: 'private text and ids' } };
  const passes = [refused, { ok: true, value: { state: 'refused', reason: 'revision_conflict' } },
    { ok: true, value: { state: 'deadline', reason: 'deadline' } },
    { ok: false, error: { code: 'consolidation_failed' } }, refused];
  let refreshes = 0;
  const upkeep = startContextMaintenance({ maintainCards: async () => passes.shift() },
    { readSet: [ns], call: () => { refreshes++; } }, { host, cards: true });
  try {
    for (let pass = 0; pass < 5; pass++) {
      assert.equal(timers.length, 1);
      timers.shift()();
      await nextTurn();
    }
    assert.deepEqual(lines, ['consolidation_failed\n', 'consolidation_failed\n']);
    assert.equal(refreshes, host ? 5 : 1);
  } finally { await upkeep.close(); }
});
