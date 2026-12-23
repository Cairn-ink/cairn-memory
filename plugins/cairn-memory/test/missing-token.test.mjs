// Automatic memory never stops without a word when its token is gone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { computer, on, token } from './missing-token-harness.mjs';

const HOUR = 60 * 60 * 1000;
const gone = /^Cairn's sign-in on this computer is gone.*npx @cairn-ink\/memory setup.*restart Claude Code/u;
const never = /^Cairn's automatic memory is not set up yet.*npx @cairn-ink\/memory setup.*restart Claude Code/u;

for (const [name, options, env] of [
  ['someone whose token is gone, with the option on', {}, on],
  ['someone who updated after the token was gone', { used: true }, {}],
]) test(`${name} is told once a day at most`, async t => {
  const f = await computer(t, options);
  const said = await f.start(env);
  assert.deepEqual(Object.keys(said), ['systemMessage'], 'for the person, not for the model');
  assert.match(said.systemMessage, gone);
  assert.equal(await f.start(env), '', 'not at every conversation');
  await f.age(23 * HOUR);
  assert.equal(await f.start(env), '');
  await f.age(25 * HOUR);
  assert.match((await f.start(env)).systemMessage, gone);
  assert.equal(await f.start(env), '');
});

test('someone who never set it up is told once, and again only when a token was there and is gone', async t => {
  const f = await computer(t);
  assert.match((await f.start()).systemMessage, never);
  for (const hours of [0, 25, 24 * 40]) {
    await f.age(hours * HOUR);
    assert.equal(await f.start(), '');
  }
  assert.equal(await f.start({ ...on, ...token }), '');
  assert.match((await f.start(on)).systemMessage, gone);
});

test('the notice follows the language of the computer, and never says that something was deleted to someone new', async t => {
  const chinese = { LANG: 'zh_TW.UTF-8' };
  const said = (await (await computer(t)).start({ ...on, ...chinese })).systemMessage;
  assert.match(said, /^Cairn 在這台電腦的登入不見了.*npx @cairn-ink\/memory setup.*重開 Claude Code/u);
  const first = (await (await computer(t)).start(chinese)).systemMessage;
  assert.match(first, /^Cairn 的自動記憶還沒有設定.*npx @cairn-ink\/memory setup.*重開 Claude Code/u);
  assert.doesNotMatch(first, /登出|不見|刪/u);
  assert.doesNotMatch((await (await computer(t)).start()).systemMessage, /sign(?:ing)? out|gone|delete/iu);
});

test('a token that comes back ends the notices, and the next loss is told at once', async t => {
  const f = await computer(t);
  assert.match((await f.start(on)).systemMessage, gone);
  assert.equal(await f.start({ ...on, ...token }), '');
  assert.equal((await readdir(f.data)).includes('automatic-memory-reminder'), false);
  assert.match((await f.start(on)).systemMessage, gone);
});

test('a run that a program started says nothing and leaves the day\'s notice to the person', async t => {
  const f = await computer(t);
  for (const entry of ['sdk-cli', 'sdk-ts', 'sdk-py']) assert.equal(await f.start({ ...on, CLAUDE_CODE_ENTRYPOINT: entry }), '');
  for (const entry of ['sdk-cli', 'sdk-ts', 'sdk-py']) assert.equal(await f.run('hook.mjs', ['recall'], { ...on, CLAUDE_CODE_ENTRYPOINT: entry }), '');
  assert.match((await f.start({ ...on, CLAUDE_CODE_ENTRYPOINT: 'cli' })).systemMessage, gone);
});

test('in the editor the first prompt says it, because the panel shows nothing that a start says', async t => {
  const f = await computer(t), editor = { ...on, CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' };
  const prompt = env => f.run('hook.mjs', ['recall'], env);
  assert.equal(await f.start(editor), '');
  const said = JSON.parse(await prompt(editor));
  assert.deepEqual(Object.keys(said), ['systemMessage'], 'for the person, not for the model');
  assert.match(said.systemMessage, gone);
  assert.equal(await prompt(editor), '', 'not with every prompt');
  assert.equal(await f.start({ ...on, CLAUDE_CODE_ENTRYPOINT: 'cli' }), '', 'once a day, wherever it was said');
  await f.age(25 * HOUR);
  assert.equal(await prompt({ ...editor, CAIRN_MEMORY_CAPTURE: 'off' }), '');
  assert.match(JSON.parse(await prompt(editor)).systemMessage, gone);
  // Someone new, and someone whose option is not on but who used it with a token.
  assert.match(JSON.parse(await (await computer(t)).run('hook.mjs', ['recall'], { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' })).systemMessage, never);
  assert.match(JSON.parse(await (await computer(t, { used: true })).run('hook.mjs', ['recall'], { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' })).systemMessage, gone);
});

test('there is no notice with a token, with saving off, or from any other hook', async t => {
  const f = await computer(t);
  assert.equal(await f.start({ ...on, ...token }), '');
  assert.equal(await f.start(token), '');
  assert.equal(await f.start({ ...on, CAIRN_MEMORY_CAPTURE: 'off' }), '');
  for (const [name, args] of [['hook.mjs', ['recall']], ['hook.mjs', ['capture-detached']], ['launch-capture.mjs', []]])
    assert.equal(await f.run(name, args, on), '');
  assert.equal((await readdir(f.data)).includes('automatic-memory-reminder'), false);
  // A relative data folder must not appear in the project.
  assert.equal(await f.start({ CLAUDE_PLUGIN_DATA: 'relative' }), '');
  assert.deepEqual(await readdir(f.project), []);
});
