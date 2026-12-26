import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { waitForFirstMessage } from '../lib/first-message.mjs';
import { translator } from '../lib/messages.mjs';
import { main } from '../lib/setup.mjs';

const since = Date.parse('2026-01-02T00:00:00.000Z');
const at = ms => new Date(since + ms).toISOString();
const state = (observed, auth = null) => JSON.stringify({ version: 1, configured: true,
  endpoint: 'https://cairn.ink', observed_at: at(observed), auth });

// steps[n] = what the plugin has written when setup looks for the nth time (undefined: nothing new).
async function run(t, steps, { env, platform = 'linux', prepare, ...options } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'first-message-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const variables = env?.(home) ?? { HOME: home };
  const path = join(variables.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'plugins/data/cairn-memory-cairn-memory/credential-state.json');
  await mkdir(dirname(path), { recursive: true });
  const put = async step => { if (steps[step] !== undefined) await writeFile(path, steps[step]); };
  await put(0);
  let time = since, looks = 0;
  const lines = [], text = translator('en');
  const write = Object.assign(line => lines.push(line), { literal: line => lines.push('whole: ' + line) });
  const result = await waitForFirstMessage(variables, { since, platform, write, t: text,
    advice: 'one line', now: () => time, sleep: async ms => { time += ms; await put(++looks); }, limitMs: 10_000, stepMs: 1_000, ...options });
  return { result, looks, path, said: lines.map(line => Object.keys(messages).find(key => messages[key] === line) ?? line) };
}
const messages = Object.fromEntries(['wait', 'started', 'ok', 'rejected', 'unreachable', 'silent', 'nothing', 'nothing_more']
  .map(name => [name, translator('en')('first_message_' + name)]));

test('an answer to a request from before setup is not taken for the first message', async t => {
  const { result, said } = await run(t, [state(-1_000, { outcome: 'ok', at: at(100) })]);
  assert.equal(result, 'nothing');
  assert.ok(!said.includes('ok'), said.join());
});

test('the first message is seen, and the waiting ends', async t => {
  const { result, said, looks } = await run(t, [undefined, undefined, state(2_000), state(2_000), state(4_000, { outcome: 'ok', at: at(4_100) })]);
  assert.deepEqual([result, said, looks], ['ok', ['wait', 'started', 'ok'], 4]);
});

test('a window that was open takes the plugin and answers at once', async t => {
  const { result, said } = await run(t, [undefined, state(500, { outcome: 'ok', at: at(700) })]);
  assert.deepEqual([result, said], ['ok', ['wait', 'ok']]);
});

test('what the plugin wrote before this setup does not count', async t => {
  const { result, said } = await run(t, [state(-1, { outcome: 'ok', at: at(-1) })]);
  assert.deepEqual([result, said], ['nothing', ['wait', 'nothing', 'whole: one line', 'nothing_more']]);
  const old = await run(t, [undefined, state(500, { outcome: 'ok', at: at(-5) })]);
  assert.deepEqual([old.result, old.said], ['started', ['wait', 'started', 'silent']]);
});

test('a refused key ends the waiting, a network failure does not', async t => {
  const refused = await run(t, [undefined, state(500, { outcome: 'rejected', at: at(600) })]);
  assert.deepEqual([refused.result, refused.said], ['rejected', ['wait', 'rejected', 'whole: npx @cairn-ink/memory@latest setup --client claude --reauthorize']]);
  const away = state(500, { outcome: 'unreachable', at: at(600) });
  const later = await run(t, [undefined, away, away, state(3_000, { outcome: 'ok', at: at(3_100) })]);
  assert.deepEqual([later.result, later.said], ['ok', ['wait', 'unreachable', 'ok']]);
  const never = await run(t, [undefined, away]);
  assert.deepEqual([never.result, never.said], ['unreachable', ['wait', 'unreachable']]);
});

test('signing in again keeps the address of another server on one line, and prints only an address', async t => {
  const command = 'whole: npx @cairn-ink/memory@latest setup --client claude --reauthorize';
  const said = async endpoint => (await run(t, [JSON.stringify({ ...JSON.parse(state(500, { outcome: 'rejected', at: at(600) })), endpoint })])).said.at(-1);
  for (const endpoint of ['https://memory.example:8443', 'http://[::1]:8080']) {
    assert.equal(await said(endpoint), command + ` --endpoint "${endpoint}"`);
  }
  for (const endpoint of ['https://cairn.ink', undefined, 'https://a.example; touch x', 'https://a.example$(x)', 'https://a.example"x']) {
    assert.equal(await said(endpoint), command, endpoint);
  }
});

test('damaged and unknown content is not a sign of life, and does not stop the waiting', async t => {
  const { result, said } = await run(t, ['{', '[]', 'null', '{"observed_at":7}', state(4_000, { outcome: 'constructor', at: at(4_000) }),
    state(5_000, { outcome: 'server-busy', at: at(5_000) }), state(6_000, { outcome: 'ok', at: at(6_000) })]);
  assert.deepEqual([result, said], ['ok', ['wait', 'started', 'ok']]);
});

test('Ctrl+C leaves without another line', async t => {
  const leaving = new AbortController();
  const { result, said } = await run(t, [], { signal: leaving.signal, sleep: async () => { leaving.abort(); throw leaving.signal.reason; } });
  assert.deepEqual([result, said], ['left', ['wait']]);
});

test('the folder Claude Code uses is the one looked at', async t => {
  const ok = [undefined, state(500, { outcome: 'ok', at: at(700) })];
  assert.equal((await run(t, ok, { env: home => ({ HOME: '/nowhere', CLAUDE_CONFIG_DIR: join(home, 'other') }) })).result, 'ok');
  assert.equal((await run(t, ok, { env: home => ({ USERPROFILE: home }), platform: 'win32' })).result, 'ok');
  assert.equal(await waitForFirstMessage({}, { platform: 'linux', write: () => assert.fail('nothing to wait for'), t: translator('en') }), 'left');
});

test('the file is only read', async t => {
  const content = state(500, { outcome: 'ok', at: at(700) });
  const { path } = await run(t, [undefined, content]);
  assert.equal(await readFile(path, 'utf8'), content);
});

test('setup asks first when it was started with sudo, and stops unless the answer is yes', { skip: !process.getuid && 'Windows has no sudo of this kind' }, async t => {
  t.mock.method(process, 'getuid', () => 0);
  const home = await mkdtemp(join(tmpdir(), 'first-message-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const go = async (env, { argv = ['setup', '--lang', 'en'], answer = '', interactive = true } = {}) => {
    const lines = [], asked = [];
    // What follows the question ends at the check of the Node version, before any tool is looked at.
    const code = await main(argv, { env: { HOME: home, PATH: home, ...env }, interactive, nodeVersion: '1.0.0', write: line => lines.push(line), platform: 'linux',
      prompt: async question => { asked.push(question); return answer; } });
    return { code, asked: asked.filter(question => question.includes('root anyway')).length, text: lines.join(' ').replace(/\s+/gu, ' ') };
  };
  for (const answer of ['', 'n', 'no']) {
    const { code, asked, text } = await go({ SUDO_USER: 'ana' }, { answer, argv: ['setup', '--local', '--lang', 'en'] });
    assert.deepEqual([code, asked], [2, 1]);
    assert.match(text, /not for yours \(ana\)/u);
    assert.match(text, /Nothing was changed\. Run it again without sudo: npx @cairn-ink\/memory@latest setup --local --lang en$/u);
  }
  assert.deepEqual(await readdir(home), []);
  // Root without sudo, sudo by root, a preview: no question. Without a terminal: said, and setup goes on.
  for (const [env, options] of [[{}], [{ SUDO_USER: 'root' }], [{ SUDO_USER: 'ana' }, { argv: ['setup', '--dry-run', '--lang', 'en'] }]]) {
    const { asked, text } = await go(env, options);
    assert.equal(asked, 0);
    assert.doesNotMatch(text, /You used sudo/u);
  }
  const quiet = await go({ SUDO_USER: 'ana' }, { interactive: false });
  assert.equal(quiet.asked, 0);
  assert.match(quiet.text, /You used sudo/u);
  assert.doesNotMatch(quiet.text, /without sudo/u);
  assert.doesNotMatch((await go({ SUDO_USER: 'ana' }, { answer: 'y' })).text, /without sudo/u);
});
