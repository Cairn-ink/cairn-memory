// The Node.js that starts the plugin can be older than the one that ran setup. Nothing works then, and it says so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, readlink, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { computer, on, token } from './missing-token-harness.mjs';

const HOUR = 60 * 60 * 1000;
const line = /^Cairn cannot save this conversation: Claude Code starts it with Node\.js \d+\.\d+\.\d+, which is too old\..*22\.16 or later.*restart Claude Code/u;
const note = '; nothing is saved or found, because Claude Code starts Cairn with an old Node.js';
const signedIn = { ...on, ...token };

// Takes away what an old Node.js does not have: no fetch before 18, no AbortSignal.any before 18.17 and 20.3.
async function old(f, missing = 'delete AbortSignal.any;', name = 'old-node.mjs') {
  const file = join(f.bin, name);
  await writeFile(file, missing);
  return { NODE_OPTIONS: `--import=${pathToFileURL(file)}` };
}
const record = f => join(f.data, 'automatic-memory-old-node');
const status = (f, env = {}) => f.run('hook.mjs', ['status', '--plugin-data', f.data], env);

for (const [name, missing] of [['Node.js 16, which has no fetch', 'delete globalThis.fetch;'], ['Node.js 18.16 or 20.2', undefined]])
  test(`${name}: the person is told once a day at most, and status says it`, async t => {
    const f = await computer(t), node = await old(f, missing);
    const said = await f.start({ ...signedIn, ...node });
    assert.deepEqual(Object.keys(said), ['systemMessage'], 'for the person, not for the model');
    assert.match(said.systemMessage, line);
    assert.equal(await f.start({ ...signedIn, ...node }), '', 'not at every conversation');
    // Claude runs status with Bash, where a newer Node.js can be the default.
    const answer = await status(f);
    assert.ok(answer.includes(note), answer);
    assert.equal(answer.trim().split('\n').length, 1);
    const age = async hours => { const at = (Date.now() - hours * HOUR) / 1000; await utimes(record(f), at, at); };
    await age(23);
    assert.equal(await f.start({ ...signedIn, ...node }), '');
    await age(25);
    assert.match((await f.start({ ...signedIn, ...node })).systemMessage, line);
  });

test('a newer Node.js ends it at the next start', async t => {
  const f = await computer(t), node = await old(f);
  assert.match((await f.start({ ...signedIn, ...node })).systemMessage, line);
  assert.equal(await f.start(signedIn), '');
  assert.equal(existsSync(record(f)), false);
  assert.ok(!(await status(f)).includes(note));
  assert.match((await f.start({ ...signedIn, ...node })).systemMessage, line, 'and the next time it is told at once');
});

test('in the editor the first prompt says it, and says nothing else', async t => {
  const f = await computer(t), node = await old(f), editor = { ...signedIn, ...node, CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' };
  assert.equal(await f.start(editor), '');
  const said = JSON.parse(await f.run('hook.mjs', ['recall'], editor));
  assert.deepEqual(Object.keys(said), ['systemMessage']);
  assert.match(said.systemMessage, line);
  assert.equal(await f.run('hook.mjs', ['recall'], editor), '', 'not with every prompt');
});

test('a start that was stopped before it spoke leaves it to the next prompt', async t => {
  const f = await computer(t), terminal = { ...signedIn, ...await old(f), CLAUDE_CODE_ENTRYPOINT: 'cli' };
  const prompt = async () => { const said = await f.run('hook.mjs', ['recall'], terminal); return said && JSON.parse(said).systemMessage; };
  assert.match(await prompt(), line);
  assert.equal(await prompt(), '');
  assert.equal(await f.start(terminal), '');
});

test('a line that nobody received is said again', async t => {
  const f = await computer(t), node = await old(f);
  const cut = await old(f, `delete AbortSignal.any; process.stdout.write = (text, done) => done(new Error('synthetic'));`, 'cut-off.mjs');
  assert.equal(await f.start({ ...signedIn, ...cut }), '');
  assert.equal(existsSync(record(f)), false);
  assert.match(JSON.parse(await f.run('hook.mjs', ['recall'], { ...signedIn, ...node })).systemMessage, line);
});

test('while saving is off for a session, a newer Node.js still ends the note in status', async t => {
  const f = await computer(t), node = await old(f);
  await f.start({ ...signedIn, ...node });
  assert.equal(await f.run('hook.mjs', ['recall'], { ...signedIn, CAIRN_MEMORY_CAPTURE: 'off' }), '');
  assert.equal(existsSync(record(f)), false);
});

for (const [name, put, there] of [
  ['a file', path => writeFile(path, 'synthetic'), async path => assert.equal(await readFile(path, 'utf8'), 'synthetic')],
  ['a folder with something in it', async path => { await mkdir(path); await writeFile(join(path, 'synthetic'), ''); },
    async path => assert.deepEqual(await readdir(path), ['synthetic'])],
  ['a link', async path => { await mkdir(`${path}-empty`); await symlink(`${path}-empty`, path); }, async path => assert.equal(await readlink(path), `${path}-empty`)],
]) test(`${name} under the name of the record is not removed, and is not taken for it`, { skip: name === 'a link' && process.platform === 'win32' }, async t => {
  const f = await computer(t), node = await old(f);
  await put(record(f));
  assert.equal(await f.start(signedIn), '');
  await there(record(f));
  assert.ok(!(await status(f)).includes(note));
  assert.match((await f.start({ ...signedIn, ...node })).systemMessage, line);
  await there(record(f));
});

test('status still answers when the data folder cannot be read', async t => {
  const f = await computer(t);
  await rm(f.data, { recursive: true });
  await writeFile(f.data, 'synthetic');
  // To Windows, what lies below a file is simply not there: the state looks new.
  assert.match(await status(f), process.platform === 'win32' ? /^Cairn automatic memory: /u : /^Cairn automatic memory: .*state_unreadable/u);
});

test('it follows the language of the computer', async t => {
  const f = await computer(t), node = await old(f);
  assert.match((await f.start({ ...signedIn, ...node, LANG: 'zh_TW.UTF-8' })).systemMessage,
    /^Cairn 存不了現在的對話：.*Node\.js 是 \d+\.\d+\.\d+，太舊了。.*22\.16 以上.*重開 Claude Code。$/u);
});

test('nobody is told who has automatic memory off, runs a program, or works in the cloud', async t => {
  const f = await computer(t, { used: true }), node = await old(f);
  for (const env of [{ ...token, CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'false' }, { ...signedIn, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' },
    { ...signedIn, CLAUDE_CODE_REMOTE: 'true' }, { ...signedIn, CAIRN_MEMORY_CAPTURE: 'off' }]) {
    assert.equal(await f.start({ ...env, ...node }), '');
    assert.equal(await f.run('hook.mjs', ['recall'], { ...env, ...node }), '');
    assert.equal(existsSync(record(f)), false);
  }
});

test('turning automatic memory off takes the note out of status', async t => {
  const f = await computer(t, { used: true }), node = await old(f);
  assert.match((await f.start({ ...signedIn, ...node })).systemMessage, line);
  assert.equal(await f.start({ ...token, ...node, CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: 'false' }), '');
  assert.equal(existsSync(record(f)), false);
  const answer = await status(f);
  assert.ok(answer.includes('automatic memory is off') && !answer.includes(note), answer);
});
