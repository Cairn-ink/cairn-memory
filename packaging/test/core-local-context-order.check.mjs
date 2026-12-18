import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { daemonVector } from '../../adapters/mcp/local-daemon-identity.mjs';
import { sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { activeStore } from '../../tools/testing/local-linked-card-fetch.qualification.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { diagnosticsKey, installCandidate, isolatedEnv, withStdio } from './fixtures/local-host-wire-replay.mjs';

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

async function read(request) {
  const { result, error } = await request('tools/call', { name: 'read_memory_context', arguments: input });
  assert.equal(error, undefined);
  assert.equal(result.isError, false, result.content[0].text);
  const { items, budget, coverage, omitted } = result._meta[diagnosticsKey];
  return { envelope: JSON.parse(result.content[0].text), items, budget, coverage, omitted };
}

async function exercise(bin, database, directory) {
  const run = order => withStdio(bin, args(database, order), directory, read);
  const defaults = await run();
  assert.deepEqual(defaults.envelope.value.items.map(item => item.body), texts.slice().reverse());
  const date = await run('date');
  const rank = await run('rank');
  assert.deepEqual(rank, defaults);
  assert.deepEqual(rank, { ...date, items: date.items.slice().reverse(), envelope: { ...date.envelope,
    value: { ...date.envelope.value, items: date.envelope.value.items.slice().reverse() } } });
}

test('installed context order changes only the rendered items and their diagnostics', async t => {
  const workspace = createTestWorkspace(t, { prefix: 'order-' });
  const output = join(workspace.path, 'out');
  const built = buildCoreLocalCandidate(output);
  const { bin } = installCandidate(join(workspace.path, 'direct'), join(output, built.archive.filename), built.package.name);
  const database = join(workspace.path, 'direct.sqlite');
  await seed(database);
  const invalid = spawnSync(process.execPath, [bin, ...args(database, 'unknown')], {
    cwd: workspace.path, env: isolatedEnv(workspace.path), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(invalid.error, undefined);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /Invalid candidate arguments/u);
  await exercise(bin, database, workspace.path);

  await t.test('managed readers share a daemon only for the same effective order', { skip: process.platform !== 'linux' }, async () => {
    const managed = await activeStore(workspace, built, output, seed);
    await exercise(managed.bin, managed.database, workspace.path);
    const descriptors = await managed.descriptors();
    assert.deepEqual(descriptors.map(d => d.identity.configuration.contextReadOrder ?? 'rank').sort(), ['date', 'rank']);
    assert.equal(descriptors.filter(d => 'contextReadOrder' in d.identity.configuration).length, 1);
    assert.equal(new Set(descriptors.map(d => d.prefix)).size, 2);
  });
});

test('daemon identity binds the effective context order only for the installed reader', t => {
  const database = join(createTestWorkspace(t).path, 'store.sqlite');
  const vector = order => daemonVector(args(database, order), { allowLinkedCards: true, allowContextReadOrder: true });
  assert.equal(daemonVector(args(database, 'rank')).eligible, false);
  assert.equal(vector('unknown').eligible, false);
  assert.deepEqual(vector(), vector('rank'));
  // The default order keeps the identity a reader had before this option existed.
  assert.deepEqual(vector('rank'), daemonVector(args(database), { allowLinkedCards: true }));
  assert.equal('contextReadOrder' in vector('rank').configuration, false);
  assert.equal(vector('date').configuration.contextReadOrder, 'date');
});
