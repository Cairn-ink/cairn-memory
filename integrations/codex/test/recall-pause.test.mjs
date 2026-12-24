import test from 'node:test';
import assert from 'node:assert/strict';
import { readControlState, setPaused } from '../../client/control-state.mjs';
import { hostedPauseStatus, observeHostedPause } from '../../client/hosted-pause.mjs';
import { active, computer, memories, paused } from './recall-harness.mjs';

// Before a prompt's memories are searched, the website is asked once whether the person
// paused, right before the query leaves. Whatever happens, no query leaves during a pause.
test('the website is asked once, right before the query leaves', async t => {
  const f = await computer(t);
  assert.match(await f.ask(), /Synthetic memory/);
  assert.deepEqual(f.asked, ['pause', 'search']);
});

test('a pause on the website stops the query, also on the first prompt', async t => {
  const f = await computer(t);
  f.website = paused;
  assert.equal(await f.ask(), '');
  assert.deepEqual(f.asked, ['pause']);
});

// An older server does not know one field and refuses the query. It is then sent again without it.
const refused = () => Response.json({ error: 'Invalid recall payload.',
  issues: [{ code: 'unrecognized_keys', path: [], keys: ['session_id'] }] }, { status: 400 });
test('a query that is sent again asks the website again', async t => {
  const f = await computer(t);
  f.search = which => which === 'search' ? refused() : Response.json({ memories });
  assert.match(await f.ask(), /Synthetic memory/);
  assert.deepEqual(f.asked, ['pause', 'search', 'pause', 'search again']);
});

for (const [name, press] of [
  ['on the website', async f => { f.website = paused; }],
  ['on the website and ended again', async f => { f.website = { ...active, generation: 2 }; f.ended = true; }],
  ['on this computer', async f => { await setPaused(f.config.root, true); }],
]) test(`a pause ${name} before a query is sent again`, async t => {
  const f = await computer(t);
  f.search = which => which === 'search' ? refused() : Response.json({ memories });
  f.onSearch = async () => { f.onSearch = () => {}; await press(f); };
  const shown = await f.ask();
  // A pause that has ended stops nothing: this prompt was typed before it and is asked about now.
  assert.deepEqual(f.asked, ['pause', 'search', 'pause', ...(f.ended ? ['search again'] : [])]);
  assert.equal(shown !== '', f.ended === true);
});

test('a pause on this computer stops everything: nobody is asked, not even about a pause', async t => {
  const f = await computer(t);
  await setPaused(f.config.root, true);
  assert.equal(await f.ask(), '');
  assert.deepEqual(f.asked, []);
});

test('a pause on this computer while the website is asked stops the query', async t => {
  const f = await computer(t);
  await observeHostedPause(f.config, 'synthetic-token'); f.asked.length = 0;
  f.onPause = () => setPaused(f.config.root, true);
  assert.equal(await f.ask(), '');
  assert.deepEqual(f.asked, ['pause']);
});

for (const [name, press] of [
  ['on this computer', f => setPaused(f.config.root, true)],
  // Another conversation on this computer has seen the pause on the website meanwhile.
  ['on the website that this computer knows of', async f => { f.website = paused; await observeHostedPause(f.config, 'synthetic-token'); }],
]) test(`a pause ${name} during the search: Codex is shown nothing`, async t => {
  const f = await computer(t);
  let delivered = 0;
  f.onSearch = () => press(f);
  const shown = await f.ask({ deliver: () => { delivered += 1; } }).catch(error => {
    assert.match(error.message, /pause_unavailable|control_changed/); return '';
  });
  assert.equal(shown, '');
  assert.equal(delivered, 0);
  assert.equal(f.asked.filter(what => what.startsWith('search')).length, 1);
});

test('without an answer from the website no query leaves', async t => {
  const f = await computer(t);
  f.website = { error: 'synthetic' };
  assert.equal(await f.ask().catch(() => ''), '');
  assert.deepEqual(f.asked, ['pause']);
  assert.equal((await hostedPauseStatus(f.config)).state, 'unavailable');
});

test('memories are handed over before the records for `status` are written', async t => {
  const f = await computer(t), order = [];
  const afterRecall = async () => { order.push((await hostedPauseStatus(f.config)).state); };
  assert.equal(await f.ask({ deliver: output => { assert.match(output, /Synthetic memory/); order.push('memories'); }, afterRecall }), '');
  assert.deepEqual(order, ['memories', 'available']);
  // A caller that gets them back must not write anything after the last look at the pause.
  order.length = 0;
  assert.match(await f.ask({ enabled: async () => { order.push('switch'); return true; }, afterRecall }), /Synthetic memory/);
  assert.deepEqual(order, ['available', 'switch']);
});

test('the records for `status` are also written when there is nothing to show', async t => {
  const f = await computer(t);
  let records = 0;
  f.search = () => Response.json({ memories: [] });
  for (const deliver of [undefined, () => assert.fail('nothing to show')]) {
    records = 0;
    assert.equal(await f.ask({ deliver, afterRecall: async () => { records += 1; } }), '');
    assert.equal(records, 1);
  }
  assert.equal((await hostedPauseStatus(f.config)).state, 'available');
  assert.equal((await readControlState(f.config.root)).paused, false);
});
