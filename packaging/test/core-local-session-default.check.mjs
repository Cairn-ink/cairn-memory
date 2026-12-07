import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { before } from 'node:test';
import { activeStore, seed } from '../../tools/testing/local-linked-card-fetch.qualification.mjs';
import { readLocalWire } from '../../tools/testing/local-session-default.qualification.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { installCandidate, withStdio } from './fixtures/local-host-wire-replay.mjs';

const input = { query: 'west dome', types: ['memory', 'card'], intent: 'current', semantic: false, deadlineMs: 5000 };
const title = 'Observing log';
const body = 'West dome\nThe shutters open at dusk.';
const cardText = title + '\n' + body;
const prepare = database => seed(database, { cards: [body], titleText: title, sessionCards: true });
const args = (database, mode) => ['--db', database, '--owner', 'synthetic-owner',
  ...(mode === undefined ? [] : ['--context-read-linked-cards', mode])];

let built, direct, output;
before(t => {
  const directory = createTestWorkspace(t, { prefix: 'lh-' });
  output = join(directory.path, 'out');
  built = buildCoreLocalCandidate(output);
  direct = installCandidate(join(directory.path, 'direct'), join(output, built.archive.filename), built.package.name);
});

async function read(request) {
  const reply = await request('tools/call', { name: 'read_memory_context', arguments: input });
  assert.equal(reply.error, undefined);
  assert.equal(reply.result.isError, false, reply.result.content[0].text);
  return JSON.parse(reply.result.content[0].text).value;
}

test('default session through the installed CLI', async t => {
  const directory = createTestWorkspace(t, { prefix: 'lh-' });
  const database = join(directory.path, 'db');
  await prepare(database);
  await withStdio(direct.bin, args(database), directory.path, async request => {
    const result = await read(request);
    const { ref, body: attached } = result.items[1] ?? {};
    assert.equal(attached, cardText);
    assert.equal(typeof ref, 'string');
    const fetch = await request('tools/call', { name: 'fetch_memory_candidate_evidence', arguments: { ref } });
    assert.equal(JSON.parse(fetch.result.content[0].text).value.page.text, body);
  });
});

test('off wire equality with the previous no-flag host', async t => {
  const directory = createTestWorkspace(t, { prefix: 'lh-' });
  const database = join(directory.path, 'db');
  await prepare(database);
  const baseline = readLocalWire(direct.bin, args(database), directory.path, input, { previousDefault: true });
  assert.equal(readLocalWire(direct.bin, args(database, 'off'), directory.path, input), baseline);
});

test('daemon identity separates off and coalesces both session spellings', { skip: process.platform !== 'linux' }, async t => {
  const directory = createTestWorkspace(t, { prefix: 'lh-' });
  const managed = await activeStore(directory, built, output, prepare);
  const run = mode => withStdio(managed.bin, args(managed.database, mode), directory.path, read);
  const defaults = await run();
  const [defaultDaemon] = await managed.descriptors();
  assert.equal(defaultDaemon.identity.configuration.contextReadLinkedCards, 'session');
  assert.equal(defaults.items[1]?.body, cardText);
  assert.equal((await run('session')).items[1]?.body, cardText);
  assert.deepEqual((await managed.descriptors()).map(item => item.prefix), [defaultDaemon.prefix]);
  const disabled = await run('off');
  assert.ok(disabled.items.every(item => typeof item.ref !== 'string'));
  const descriptors = await managed.descriptors();
  assert.equal(descriptors.length, 2);
  assert.equal(new Set(descriptors.map(item => item.prefix)).size, 2);
  assert.deepEqual(descriptors.map(item => item.identity.configuration.contextReadLinkedCards).sort(), ['off', 'session']);
});
