import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { daemonVector } from '../../adapters/mcp/local-daemon-identity.mjs';
import { fixture } from '../../packages/core/test/helpers/context-read-compact.mjs';
import { sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { activeStore } from '../../tools/testing/local-linked-card-fetch.qualification.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { installCandidate, withStdio } from './fixtures/local-host-wire-replay.mjs';

const owner = 'synthetic-owner';
const scope = { owner, namespace: 'personal\0' };
const input = { query: 'telescope', types: ['memory'], intent: 'current', semantic: false, deadlineMs: 5000 };
const texts = ['The telescope is at the far end of the east hall.', 'Telescope'];
const args = (database, order) => ['--db', database, '--owner', owner,
  ...(order === undefined ? [] : ['--context-read-order', order])];

async function seed(database) {
  const runtime = await openStorage(database);
  try {
    const { uow, memories } = runtime.storage;
    await uow.run(owner, { pauseLock: true }, async tx => {
      for (const [i, text] of texts.entries()) {
        const date = Date.UTC(2026, 0, i + 1);
        await memories.insert(tx, scope, { text, textHash: 'sha256:' + sha256(text),
          kind: 'fact', origin: 'explicit', confidence: 1, embedding: null,
          source: { kind: 'import', client: null, sessionId: null } },
        [{ client: 'fixture', sessionId: String(i), messageId: String(i), role: 'user', excerpt: text, occurredAtMs: date }], date);
      }
    });
  } finally { await runtime.close(); }
}

const ranked = texts.slice().reverse();

function delivered(bin, argv, directory) {
  return withStdio(bin, argv, directory, async request => {
    const { result, error } = await request('tools/call', { name: 'read_memory_context', arguments: input });
    assert.equal(error, undefined);
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text).value.items.map(item => item.body);
  });
}

test('direct host defaults to relevance and accepts the documented date switch', async t => {
  const { path } = createTestWorkspace(t, { prefix: 'order-' });
  const output = join(path, 'out');
  const built = buildCoreLocalCandidate(output);
  const { bin } = installCandidate(join(path, 'direct'), join(output, built.archive.filename), built.package.name);
  const database = join(path, 'direct.sqlite');
  await seed(database);
  const defaults = await delivered(bin, args(database), path);
  assert.deepEqual(defaults, ranked);
  assert.deepEqual(await delivered(bin, args(database, 'rank'), path), defaults);
  assert.deepEqual(await delivered(bin, [...args(database), "--context-read-order", "date"], path), texts);
});

test('managed default and rank reuse one worker while date uses another', { skip: process.platform !== 'linux' }, async t => {
  const workspace = createTestWorkspace(t, { prefix: 'order-' });
  const output = join(workspace.path, 'out');
  const managed = await activeStore(workspace, buildCoreLocalCandidate(output), output, seed);
  const run = order => delivered(managed.bin, args(managed.database, order), workspace.path);
  assert.deepEqual(await run(), ranked);
  const initial = await managed.descriptors();
  assert.equal(initial.length, 1);
  assert.deepEqual(await run('rank'), ranked);
  assert.deepEqual((await managed.descriptors()).map(d => d.owner), [initial[0].owner]);
  assert.deepEqual(await run('date'), texts);
  const both = await managed.descriptors();
  assert.equal(both.length, 2);
  const date = both.find(d => d.identity.configuration.contextReadOrder === 'date');
  assert.ok(date);
  assert.notEqual(date.owner.pid, initial[0].owner.pid);
  assert.deepEqual(both.find(d => d !== date).owner, initial[0].owner);
});

test('only date changes the default daemon identity', t => {
  const database = join(createTestWorkspace(t).path, 'store.sqlite');
  const vector = order => daemonVector(args(database, order), { allowLinkedCards: true, allowContextReadOrder: true });
  assert.deepEqual(vector(), vector('rank'));
  for (const reader of [vector(), vector('rank')]) {
    assert.equal('contextReadOrder' in reader.configuration, false);
    assert.deepEqual(reader, daemonVector(args(database), { allowLinkedCards: true }));
  }
  assert.equal(vector('date').configuration.contextReadOrder, 'date');
  assert.equal(vector('unknown').eligible, false);
});

test('core without a local order still delivers compact memories by date', async () => {
  const { read } = fixture(texts.map((body, i) => ({ body, occurredAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString() })));
  assert.deepEqual((await read()).assembly.items.map(item => item.body), texts);
});
