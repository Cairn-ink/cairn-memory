// A running Claude Code rewrites its own profile about every half minute, so the
// file is almost never the same before and after the browser step.
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';

const lib = process.env.CAIRN_SETUP_TEST_PACKAGE
  ? pathToFileURL(join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'lib/'))
  : new URL('../lib/', import.meta.url);
const { installHandoff } = await import(new URL('handoff-install.mjs', lib));
const { messages } = await import(new URL('messages.mjs', lib));

const json = async path => JSON.parse(await readFile(path, 'utf8'));
// Replace the file in one step, as the app does.
async function put(path, value) {
  await writeFile(path + '.app', JSON.stringify(value, null, 2));
  await rename(path + '.app', path);
}

async function fixture(t) {
  const { path: home } = createTestWorkspace(t, { prefix: 'handoff-live-' });
  await mkdir(join(home, '.claude'));
  const profile = join(home, '.claude.json'), settings = join(home, '.claude', 'settings.json');
  await put(profile, { numStartups: 1, mcpServers: { other: { command: 'other' } } });
  await put(settings, { model: 'opus', hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'mine' }] }] } });
  return { home, profile, settings, ctx: { clients: ['claude'], env: {}, home } };
}

const ours = value => Object.values(value.hooks).flat().flatMap(group => group.hooks)
  .filter(item => item.command.includes('.cairn-handoff')).length;

// Calls `work` again and again until the returned function is called.
function repeat(work, every) {
  let on = true;
  const done = (async () => { while (on) { await work(); await sleep(every); } })();
  return async () => { on = false; await done; };
}

test('a profile that Claude Code keeps changing still gets the connection', async t => {
  const { ctx, profile, settings } = await fixture(t);
  let count = 1, saved = 0;
  const stop = repeat(async () => put(profile, { ...await json(profile), numStartups: ++count }), 40);
  try {
    await installHandoff({ ...ctx, authorize: async () => { await sleep(200); return () => { saved++; }; } });
  } finally { await stop(); }
  assert.equal(saved, 1);
  const value = await json(profile);
  assert.equal(value.numStartups, count);
  assert.deepEqual(value.mcpServers.other, { command: 'other' });
  assert.equal(value.mcpServers.cairn_handoff.type, 'stdio');
  assert.equal(ours(await json(settings)), 3);
  assert.equal((await json(settings)).hooks.UserPromptSubmit[0].hooks[0].command, 'mine');
});

test('settings that Claude Code puts back once are written again, with every hook only once', async t => {
  const { ctx, profile, settings } = await fixture(t);
  await installHandoff({ ...ctx, authorize: async () => {} });
  const first = await json(settings);
  const old = await json(profile), oldSettings = await json(settings);
  // An earlier version of the helper, registered the same way.
  const entry = old.mcpServers.cairn_handoff.args[1], hash = entry.match(/[a-f0-9]{64}/u)[0], before = '0'.repeat(64);
  const earlier = value => JSON.parse(JSON.stringify(value).replaceAll(hash, before));
  await put(profile, earlier(old));
  await put(settings, earlier(oldSettings));
  let undone = 0;
  const stop = repeat(async () => {
    if (undone || !(await readFile(settings, 'utf8')).includes(hash)) return;
    undone++;
    await put(profile, earlier(old));
    await put(settings, earlier(oldSettings));
  }, 5);
  try { await installHandoff({ ...ctx, authorize: async () => {} }); } finally { await stop(); }
  assert.equal(undone, 1);
  assert.equal((await json(profile)).mcpServers.cairn_handoff.args[1], entry);
  assert.deepEqual(await json(settings), first);
});

test('our own entry changed or removed by somebody else during the browser step is left alone', async t => {
  const { ctx, profile, settings } = await fixture(t);
  const empty = await json(profile);
  await installHandoff({ ...ctx, authorize: async () => {} });
  const installed = await json(profile);
  const hash = installed.mcpServers.cairn_handoff.args[1].match(/[a-f0-9]{64}/u)[0];
  const version = letter => JSON.parse(JSON.stringify(installed).replaceAll(hash, letter.repeat(64)));
  const foreign = { mcpServers: { cairn_handoff: { command: 'private' } } };
  for (const [name, before, theirs] of [
    ['a foreign entry instead of none', empty, foreign], ['a foreign entry instead of ours', installed, foreign],
    ['another version instead of ours', version('a'), version('b')], ['another version instead of none', empty, version('b')],
    ['ours removed', version('a'), empty],
  ]) {
    await put(profile, before);
    const kept = await readFile(settings, 'utf8');
    let saved = 0;
    await assert.rejects(installHandoff({ ...ctx, authorize: async () => { await put(profile, theirs); return () => { saved++; }; } }), undefined, name);
    assert.equal(saved, 0, name);
    assert.deepEqual(await json(profile), theirs, name);
    assert.equal(await readFile(settings, 'utf8'), kept, name);
  }
});

test('a setup that fails after Claude Code wrote again takes out only its own part', async t => {
  // First setup, upgrade, or upgrade of a partial setup; Claude Code wrote neither file, one of them, or both.
  for (const start of ['first', 'bare', 'upgrade', 'upgrade without hooks', 'upgrade without PostToolUse']) for (const wrote of [[], ['profile'], ['settings'], ['profile', 'settings']]) {
    const { ctx, ...files } = await fixture(t);
    if (start === 'bare') { await put(files.profile, {}); await put(files.settings, {}); }
    if (start.startsWith('upgrade')) {
      await installHandoff({ ...ctx, authorize: async () => {} });
      const hash = (await json(files.profile)).mcpServers.cairn_handoff.args[1].match(/[a-f0-9]{64}/u)[0];
      for (const path of [files.profile, files.settings]) await put(path, JSON.parse((await readFile(path, 'utf8')).replaceAll(hash, '0'.repeat(64))));
      const value = await json(files.settings);
      if (start.endsWith('PostToolUse')) delete value.hooks.PostToolUse;
      if (start.endsWith('hooks')) value.hooks = { UserPromptSubmit: value.hooks.UserPromptSubmit.slice(0, 1) };
      assert.equal(ours(value), start === 'upgrade' ? 3 : start.endsWith('hooks') ? 0 : 2);
      await put(files.settings, value);
    }
    const before = { profile: await readFile(files.profile, 'utf8'), settings: await readFile(files.settings, 'utf8') };
    await assert.rejects(installHandoff({ ...ctx, authorize: async () => async () => {
      assert.ok((await json(files.profile)).mcpServers.cairn_handoff);
      for (const key of wrote) await put(files[key], { ...await json(files[key]), later: true });
      throw new Error('not saved');
    } }), error => error.message === 'not saved' && error.left === undefined);
    for (const key of ['profile', 'settings']) {
      const label = [start, 'wrote', ...wrote].join(' ');
      if (!wrote.includes(key)) assert.equal(await readFile(files[key], 'utf8'), before[key], label);
      else assert.deepEqual(await json(files[key]), { ...JSON.parse(before[key]), later: true }, label);
    }
  }
});

test('a file that cannot be cleaned up is named and not overwritten', async t => {
  for (const key of ['profile', 'settings']) for (const broken of [text => text + 'not JSON', () => '{', () => '', () => undefined]) {
    const { ctx, ...files } = await fixture(t);
    const other = key === 'profile' ? 'settings' : 'profile', before = await readFile(files[other], 'utf8');
    let text;
    await assert.rejects(installHandoff({ ...ctx, authorize: async () => async () => {
      text = broken(await readFile(files[key], 'utf8'));
      if (text === undefined) await unlink(files[key]);
      else await writeFile(files[key], text);
      throw new Error('not saved');
    } }), error => {
      assert.equal(error.message, 'not saved');
      // An empty or removed file holds nothing of ours.
      assert.deepEqual(error.left, text ? [files[key]] : undefined);
      return true;
    });
    assert.equal(await readFile(files[key], 'utf8').catch(() => undefined), text);
    assert.equal(await readFile(files[other], 'utf8'), before);
  }
  assert.match(messages.handoff_left.en, /\{path\}/u);
});

test('a profile that never keeps the entry ends with its own message and saves no sign-in', async t => {
  const { ctx, profile, settings } = await fixture(t);
  const without = await json(profile), before = await json(settings);
  let saved = 0;
  const stop = repeat(async () => {
    if ((await readFile(profile, 'utf8')).includes('cairn_handoff')) await put(profile, without);
  }, 5);
  try {
    await assert.rejects(installHandoff({ ...ctx, authorize: async () => () => { saved++; } }), { code: 'handoff_busy' });
  } finally { await stop(); }
  assert.equal(saved, 0);
  assert.deepEqual(await json(profile), without);
  assert.deepEqual(await json(settings), before);
  assert.match(messages.handoff_busy.en, /do not need to close/u);
});
