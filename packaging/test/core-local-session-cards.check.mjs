import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { daemonVector } from '../../adapters/mcp/local-daemon-identity.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { createContinuations } from '../core-local/continuations.mjs';
import { createLocalProvider } from '../core-local/local-provider.mjs';
import { callTool } from '../core-local/wire-tools.mjs';
import { activeStore, seed } from '../../tools/testing/local-linked-card-fetch.qualification.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { installCandidate, isolatedEnv, snapshotKey, withStdio } from './fixtures/local-host-wire-replay.mjs';

const owner = 'synthetic-owner';
const input = { query: 'west dome', types: ['memory', 'card'], intent: 'current', semantic: false, deadlineMs: 5000 };
const body = 'West dome\nThe shutters open at dusk.';
const prepare = database => seed(database, { cards: [body], sessionCards: true });
const modeArgs = (database, mode) => ['--db', database, '--owner', owner, '--context-read-linked-cards', mode];

async function call(request, name, args) {
  const reply = await request('tools/call', { name, arguments: args });
  assert.equal(reply.error, undefined);
  assert.equal(reply.result.isError, false);
  return JSON.parse(reply.result.content[0].text).value;
}

async function exercise(bin, database, directory) {
  const read = request => call(request, 'read_memory_context', input);
  const on = await withStdio(bin, modeArgs(database, 'on'), directory, read);
  assert.equal(on.items.length, 1);
  assert.equal(on.omissions, undefined);
  const modes = await withStdio(bin, modeArgs(database, 'session'), directory, async request => {
    const session = await read(request);
    assert.deepEqual(session.items.slice(0, 1), on.items);
    assert.equal(session.items.length, 2);
    const { ref } = session.items[1];
    assert.equal(typeof ref, 'string');
    const result = await call(request, 'fetch_memory_candidate_evidence', { ref });
    assert.equal(result.page.text, body);
    return session.items.length;
  });
  assert.equal(modes, 2);
}

test('only the installed host offers session attachment', async t => {
  const workspace = createTestWorkspace(t);
  const output = join(workspace.path, 'out');
  const built = buildCoreLocalCandidate(output);
  await t.test('direct startup and invalid value', async () => {
    const direct = installCandidate(join(workspace.path, 'direct'), join(output, built.archive.filename), built.package.name);
    const database = join(workspace.path, 'direct.sqlite');
    await prepare(database);
    const rejected = spawnSync(process.execPath, [direct.bin, ...modeArgs(database, 'unknown')], {
      cwd: workspace.path, env: isolatedEnv(workspace.path), encoding: 'utf8', timeout: 5000,
    });
    assert.equal(rejected.error, undefined);
    assert.equal(rejected.status, 2);
    assert.equal(rejected.stdout, '');
    assert.match(rejected.stderr, /Invalid candidate arguments/u);
    assert.equal(daemonVector(modeArgs(database, 'session')).eligible, false);
    await exercise(direct.bin, database, workspace.path);
  });
  await t.test('managed startup keeps the modes in distinct daemon identities', { skip: process.platform !== 'linux' }, async () => {
    const managed = await activeStore(workspace, built, output, prepare);
    await exercise(managed.bin, managed.database, workspace.path);
    const descriptors = await managed.descriptors();
    assert.equal(descriptors.length, 2);
    assert.deepEqual(descriptors.map(item => item.identity.configuration.contextReadLinkedCards).sort(), ['on', 'session']);
    assert.equal(new Set(descriptors.map(item => item.prefix)).size, 2);
  });
});

test('the provider v2 reader keeps session attachment', async t => {
  const workspace = createTestWorkspace(t);
  const database = join(workspace.path, 'v2.sqlite');
  await prepare(database);
  const { embedder: { model, dimensions } } = createLocalProvider({});
  let posts = 0;
  const runtime = await openStorage(database, undefined, { contextReadLinkedCards: 'session', provider: {
    owner, key: 'synthetic', authorize() {}, authorizeV2() {},
    async request() {
      posts++;
      return Response.json({ object: 'list', model, data: [{ index: 0, embedding: [1, ...Array(dimensions - 1).fill(0)] }] });
    },
  } });
  t.after(() => runtime.close());
  const scope = { owner, namespace: 'personal\0' };
  const handles = createContinuations();
  const tool = async (name, args) => {
    const reply = await callTool(runtime.service, scope, handles, name, args, undefined, runtime.recall, true);
    assert.equal(reply.isError, false, reply.content[0].text);
    return { value: JSON.parse(reply.content[0].text).value, meta: reply._meta };
  };
  const read = await tool('read_memory_context', input);
  assert.equal(read.value.items.length, 2);
  const { ref } = read.value.items[1];
  assert.equal(typeof ref, 'string');
  assert.equal((await tool('fetch_memory_candidate_evidence', { ref })).value.page.text, body);
  const redeemed = await tool('fetch_memory_candidate_evidence', { snapshot: read.meta[snapshotKey] });
  assert.equal(redeemed.value.items.filter(item => item.type === 'card').length, 1);
  assert.equal(posts, 0);
});
