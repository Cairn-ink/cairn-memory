// A pause on the website belongs to an account. Two accounts on one computer have numbers of their own,
// and neither may block the other one or hide its pause.
import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { hostedPauseRecord, observeHostedPause } from '../lib/hosted-pause.mjs';
import { hostedTargetId } from '../lib/http.mjs';
import { assistant, computer, jsonl, user } from './turn-capture-harness.mjs';

const SECOND = { CLAUDE_PLUGIN_OPTION_API_TOKEN: 'synthetic-other-token' };
const said = (...names) => names.flatMap(name => [`${name} question`, `${name} answer`]);
const words = f => f.texts().flat();
/** One turn. The website answers with `f.pause`: whichever account asks, it is that of the account. */
async function say(f, name, env) {
  const hook = { prompt_id: `synthetic-turn-${name}` };
  await f.ask(env, hook);
  await f.write([user(`${name} question`, { promptId: hook.prompt_id }), assistant(`${name} answer`)]);
  await f.save(await f.size(), 'Stop', env, hook);
}
const both = (name, body) => { for (const [system, how] of Object.entries({ 'macOS and Linux': {}, Windows: { portable: true } }))
  test(`${system}: ${name}`, { timeout: 90000 }, async t => body(await computer(t, how))); };
/** The first account has paused memory on the website and turned it on again. */
async function pausedBefore(f) {
  await f.start();
  await say(f, 'First');
  f.pause = { paused: true, generation: 1 };
  await say(f, 'Private');
  f.pause = { generation: 1 };
  await say(f, 'Resumed');
  await say(f, 'Second');
  assert.deepEqual(words(f).slice(-2), said('Second'));
  assert.doesNotMatch(words(f).join(), /Private/);
  return words(f).length;
}

for (const how of ['a new conversation', 'the same conversation']) both(`the pause of one account does not stop another one in ${how}`, async f => {
  const before = await pausedBefore(f);
  f.pause = { generation: 0 };
  // The new conversation has the same file here. Only what comes after its start is its own.
  if (how === 'a new conversation') f.session = 'synthetic-other';
  await f.start('resume', SECOND);
  await say(f, 'Third', SECOND);
  await say(f, 'Fourth', SECOND);
  assert.deepEqual(words(f).slice(before), said('Third', 'Fourth'));
  assert.equal(f.tokens.at(-1), 'synthetic-other-token');
});

both('what one account says during its pause stays out, also when another one has the same number', async f => {
  await pausedBefore(f);
  f.pause = { generation: 0 };
  await f.start('resume', SECOND);
  await say(f, 'Third', SECOND);
  f.pause = { paused: true, generation: 1 };
  await say(f, 'Secret', SECOND);
  f.pause = { generation: 1 };
  await say(f, 'Fourth', SECOND);
  await say(f, 'Last', SECOND);
  assert.doesNotMatch(words(f).join(), /Secret/);
  assert.deepEqual(words(f).slice(-2), said('Last'));
});

both('the first account goes on where it was', async f => {
  await pausedBefore(f);
  f.pause = { generation: 0 };
  await f.start('resume', SECOND);
  await say(f, 'Third', SECOND);
  f.pause = { generation: 1 };
  await f.start('resume');
  const before = words(f).length;
  await say(f, 'Back');
  assert.deepEqual(words(f).slice(before), said('Back'));
});

test('macOS and Linux: a new conversation begins with the record of its own account', { timeout: 60000 }, async t => {
  const f = await computer(t);
  await pausedBefore(f);
  const before = words(f).length, session_id = 'synthetic-new', transcript_path = join(f.workspace.path, 'new.jsonl'), prompt_id = 'synthetic-turn-New';
  await f.run('hook.mjs', ['start-boundary'], { hook_event_name: 'SessionStart', source: 'startup', session_id, transcript_path });
  // The computer was too busy for the hook of the prompt, which could make up for the start.
  await writeFile(transcript_path, jsonl([user('New question', { promptId: prompt_id }), assistant('New answer')]));
  f.session = session_id;
  await f.save(undefined, 'Stop', undefined, { transcript_path, prompt_id });
  assert.deepEqual(words(f).slice(before), said('New'));
});

test('another tool on this computer that names no account does not stop this one', { timeout: 60000 }, async t => {
  const f = await computer(t);
  let endpoint, asked = 0;
  f.before = request => { endpoint = `http://${request.headers.host}`; if (request.url === '/api/memory/recall') asked += 1; };
  await f.start();
  await say(f, 'First');
  const config = { root: f.dataDir, endpoint };
  f.pause = { generation: 7 };
  await observeHostedPause(config, 'synthetic-other-token', AbortSignal.timeout(5000));
  f.pause = { generation: 0 };
  // An older Claude Code gives the hook no id, so nothing else has looked at the account yet.
  asked = 0;
  await f.ask({ CAIRN_MEMORY_CAPTURE: 'off' });
  assert.equal(asked, 1);
  await say(f, 'Second');
  await say(f, 'Third');
  assert.deepEqual(words(f).slice(-2), said('Third'));
  // Each has its own record. No name holds the token or the plain hash that the positions hold.
  const { hostedAccount } = await f.state(), records = (await readdir(join(f.dataDir, 'hosted-pause'))).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
  assert.deepEqual(records.sort(), [hostedTargetId(config), hostedPauseRecord({ ...config, hostedAccount })].map(name => `${name}.json`).sort());
  assert.ok(!records.some(name => name.includes(hostedAccount)));
});
