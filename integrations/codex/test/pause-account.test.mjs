// A pause on the website belongs to an account. Two accounts on one computer have numbers of their own,
// and neither may block the other one or hide its pause.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { hostedPauseRecord, observeHostedPause } from '../../client/hosted-pause.mjs';
import { hostedTargetId } from '../../client/transport-hosted.mjs';
import { captureStopNotice, lastPauseBytes, withAccount, writeCredential } from '../installed-state.mjs';
import { unchecked } from './unchecked-host.mjs';

async function computer(t) {
  const f = await unchecked(t), others = globalThis.fetch;
  // The website answers each account with its own state.
  f.website = { synthetic: { generation: 0 }, second: { generation: 0 } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!url.endsWith('/pause-state')) return others(url, options);
    const account = new Headers(options.headers).get('authorization').slice('Bearer '.length);
    return Response.json({ paused: false, enforced: true, ...f.website[account] });
  });
  f.signIn = async token => { await writeCredential(f.installation, f.config.endpoint, token); await f.hook('SessionStart', { source: 'resume' }).catch(() => {}); };
  // The first account has paused memory on the website and turned it on again.
  await f.hook('SessionStart', { source: 'startup' });
  await f.turn('first one');
  f.website.synthetic = { paused: true, generation: 1 };
  await f.turn('first private').catch(() => {});
  f.website.synthetic = { generation: 2 };
  await f.turn('first resumed').catch(() => {});
  await f.turn('first two');
  assert.equal(f.sent.at(-1), 'first two');
  assert.ok(!f.sent.includes('first private'));
  return f;
}

test('the pause of one account does not stop another one', async t => {
  const f = await computer(t), before = f.sent.length;
  await f.signIn('second');
  await f.turn('second one');
  await f.turn('second two');
  assert.deepEqual(f.sent.slice(before), ['second one', 'second two']);
  assert.deepEqual(f.tokens.slice(before), ['second', 'second']);
});

test('the pause of one account does not stop the search of another one', async t => {
  const f = await computer(t), searches = () => f.requests.filter(url => url.endsWith('/recall')).length;
  // A prompt searches only after this version of Codex was checked.
  await f.verdict('qualified');
  await f.hook('UserPromptSubmit');
  const before = searches();
  assert.equal(before, 1);
  await f.signIn('second');
  await f.hook('UserPromptSubmit');
  assert.equal(searches(), before + 1);
  f.website.second = { paused: true, generation: 1 };
  await f.hook('UserPromptSubmit').catch(() => {});
  assert.equal(searches(), before + 1);
  // The first account is not paused, and goes on.
  await f.signIn('synthetic');
  await f.hook('UserPromptSubmit');
  assert.equal(searches(), before + 2);
});

test('what one account says during its pause stays out, also when another one has the same number', async t => {
  const f = await computer(t), before = f.sent.length;
  await f.signIn('second');
  await f.turn('second one');
  f.website.second = { paused: true, generation: 1 };
  await f.turn('second private').catch(() => {});
  f.website.second = { generation: 2 };
  await f.turn('second resumed').catch(() => {});
  await f.turn('second two');
  assert.ok(!f.sent.includes('second private'));
  assert.deepEqual([f.sent[before], f.sent.at(-1)], ['second one', 'second two']);
});

test('the notice about saving asks about the pause of this account', async t => {
  const f = await computer(t), notice = token => captureStopNotice(f.installation, f.config,
    { hook_event_name: 'SessionStart' }, { status: 'changed' }, { env: { LANG: 'en' }, ...token });
  await writeCredential(f.installation, f.config.endpoint, 'second');
  f.website.second = { paused: true, generation: 1 };
  await f.hook('SessionStart', { source: 'resume' }).catch(() => {});
  assert.equal(await notice(), '');
  await writeCredential(f.installation, f.config.endpoint, 'synthetic');
  assert.match(await notice(), /Codex changed its format/);
});

test('without a record of this account the one of an earlier version counts', async t => {
  const f = await unchecked(t), folder = join(f.root, 'hosted-pause');
  const address = hostedTargetId(f.config) + '.json', own = hostedPauseRecord(await withAccount(f.config, 'synthetic')) + '.json';
  // An earlier version kept one record for the address.
  await rm(join(folder, own));
  await observeHostedPause(f.config, 'synthetic');
  assert.deepEqual((await readdir(folder)).filter(name => name.endsWith('.json')), [address]);
  assert.equal(JSON.parse(await lastPauseBytes(f.config, 'synthetic')).generation, 0);
  assert.equal(JSON.parse(await lastPauseBytes(f.config)).generation, 0);
  await f.hook('SessionStart', { source: 'startup' });
  assert.ok((await readdir(folder)).includes(own));
  assert.notEqual(own, address);
});
