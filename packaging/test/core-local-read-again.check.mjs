import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { serveStdio } from '../core-local/host.mjs';
import { diagnosticsKey } from './fixtures/local-host-wire-replay.mjs';

const owner = 'reader', scope = { owner, namespace: 'personal\0' };
const query = { query: 'sandpiper', types: ['memory'], intent: 'current', semantic: false };

for (const [name, answer] of [['find_memory_candidates', /"memoryId"/u], ['read_memory_context', /Sandpiper observation/u]]) {
  test(`${name} says that it can be tried again after it ran out of time, and answers then`, async t => {
    const { path } = createTestWorkspace(t), database = join(path, 'memory.db');
    // Without background work, the first read has to build the search index itself.
    const runtime = await openStorage(database);
    t.after(() => runtime.close());
    await runtime.storage.uow.run(owner, { pauseLock: true }, async tx => {
      for (let i = 0; i < 300; i++) {
        const text = `Sandpiper observation ${i}.`;
        await runtime.storage.memories.insert(tx, scope, { text, kind: 'fact', origin: 'explicit', confidence: 1, embedding: null,
          textHash: 'sha256:' + createHash('sha256').update(text).digest('hex'), source: { kind: 'mcp', client: null, sessionId: null } }, [], i + 1);
      }
    });
    const input = new PassThrough(), output = new PassThrough();
    const serving = serveStdio(input, output, { database, owner }, { shared: { runtime, async authorize() {} } });
    const call = async (id, limit) => {
      const reply = new Promise(resolve => output.once('data', resolve));
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { ...query, ...limit } } }) + '\n');
      return JSON.parse(await reply).result;
    };
    const first = await call(1, { deadlineMs: 1 });
    assert.equal(first.isError, true);
    const { code, retryable, details } = JSON.parse(first.content[0].text).error;
    assert.deepEqual({ code, retryable }, { code: 'index_unavailable', retryable: true });
    assert.equal((details ?? first._meta[diagnosticsKey].candidates).coverage.stops.deadline, true);
    // A slow computer may need more than one more read. Each one has to say again that it can be tried again.
    let next = await call(2, { deadlineMs: 5000 });
    for (let id = 3; next.isError && id < 12; id++) {
      assert.equal(JSON.parse(next.content[0].text).error.retryable, true, next.content[0].text);
      next = await call(id, { deadlineMs: 5000 });
    }
    assert.equal(next.isError, false, next.content[0].text);
    assert.match(next.content[0].text, answer);
    input.end();
    await serving;
  });
}

for (const [code, deadline] of [['index_unavailable', false], ['evidence_unavailable', true]]) {
  test(`${code} stays without a second try when ${deadline ? 'it is not about the search index' : 'there was time left'}`, async () => {
    const input = new PassThrough(), output = new PassThrough();
    const service = { async readContext() {
      throw Object.assign(new Error('synthetic'), { code, retryable: false, diagnostics: { coverage: { stops: { deadline } } } });
    } };
    const serving = serveStdio(input, output, { database: '/synthetic/not-opened.sqlite', owner }, { shared: { runtime: { service }, async authorize() {} } });
    const reply = new Promise(resolve => output.once('data', resolve));
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_memory_context', arguments: query } }) + '\n');
    const { error } = JSON.parse(JSON.parse(await reply).result.content[0].text);
    assert.deepEqual(error, { code, retryable: false });
    await serving;
  });
}
