// A client that names its account keeps a record of the pause for each account. One that names none
// keeps the record of the address alone, as before.
import assert from 'node:assert/strict';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { deferred } from '../../../tools/testing/deferred.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { hostedPauseMode, hostedPauseRecord, observeHostedPause, withHostedPauseGate } from '../hosted-pause.mjs';
import { stateLock } from '../state-lock.mjs';
import { hostedTargetId } from '../transport-hosted.mjs';

const endpoint = 'http://127.0.0.1:1';
async function accounts(t) {
  const { path } = createTestWorkspace(t), root = join(path, 'state');
  await mkdir(root, { mode: 0o700 });
  const site = {}, all = {};
  t.mock.method(globalThis, 'fetch', async (_, { headers }) => Response.json({ enforced: true, ...site[headers.authorization.split(' ')[1]] }));
  for (const name of ['first', 'second', 'nameless'])
    all[name] = { config: { root, endpoint, ...(name === 'nameless' ? {} : { hostedAccount: `synthetic-${name}` }) },
      set: (generation, paused = false) => { site[name] = { generation, paused }; },
      observe(options) { return observeHostedPause(this.config, name, undefined, options); },
      open(generation) { return withHostedPauseGate(this.config, generation, () => 'open', { deadlineMs: performance.now() + 5000 }); } };
  return { root, ...all };
}

test('each account has a record of its own, and a client without a name keeps the old one', async t => {
  const { root, first, second, nameless } = await accounts(t);
  first.set(3); second.set(0); nameless.set(5);
  for (const one of [first, second, nameless]) await one.observe();
  assert.equal(await first.open(3), 'open');
  assert.equal(await second.open(0), 'open');
  assert.equal(await nameless.open(5), 'open');
  const names = [first, second, nameless].map(({ config }) => hostedPauseRecord(config));
  assert.equal(new Set(names).size, 3);
  assert.equal(names[2], hostedTargetId({ endpoint }));
  assert.deepEqual((await readdir(join(root, 'hosted-pause'))).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort(), names.map(name => `${name}.json`).sort());
  // The pause of one closes only its own.
  second.set(1, true);
  await second.observe();
  await assert.rejects(second.open(1), /pause_unavailable/);
  assert.equal(await first.open(3), 'open');
  // A number that goes down is still refused within one account.
  first.set(2);
  await assert.rejects(first.observe(), /pause_unavailable/);
});

test('on Windows, where the state stays in the process, the accounts are apart too', async t => {
  const { first, second } = await accounts(t);
  for (const { config } of [first, second]) hostedPauseMode(config, 'win32');
  first.set(3); second.set(0);
  await first.observe(); await second.observe();
  assert.equal(await first.open(3), 'open');
  assert.equal(await second.open(0), 'open');
});

test('a pause that finds the records busy is written to its own account later', { timeout: 20000 }, async t => {
  const { root, first, second } = await accounts(t);
  first.set(0); second.set(0);
  await first.observe(); await second.observe();
  const held = deferred(), release = deferred();
  const holder = stateLock(join(root, 'hosted-pause.gate'), async () => { held.resolve(); await release.promise; });
  await held.promise;
  second.set(1, true);
  // It gives up waiting, but what it saw stays behind.
  await assert.rejects(second.observe({ deadlineMs: performance.now() + 600 }));
  release.resolve(); await holder;
  // The next client on this computer writes it down, whichever account that one has.
  assert.equal(await first.open(0), 'open');
  assert.deepEqual((await readdir(join(root, 'hosted-pause-pending'))).filter(name => name.endsWith('.json')), []);
  await assert.rejects(second.open(0), /pause_unavailable/);
});
