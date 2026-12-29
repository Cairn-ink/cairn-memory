// Setup turns on Claude Code's own updates for the plugin, but only where the person has not chosen.
// Claude Code's menu writes true or false; the field is missing until the menu has been used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { turnOnPluginUpdates } from '../lib/plugin-auto-update.mjs';

const source = { source: 'github', repo: 'Cairn-ink/cairn-memory' };
const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';

function profile(t, { known = { 'cairn-memory': { source, installLocation: '/somewhere' } }, settings, directory = '.claude' } = {}) {
  const home = createTestWorkspace(t, { prefix: 'cairn-plugin-updates-' }).path;
  const config = join(home, directory), path = join(config, 'settings.json');
  mkdirSync(join(config, 'plugins'), { recursive: true, mode: 0o700 });
  const knownPath = join(config, 'plugins', 'known_marketplaces.json');
  if (known !== undefined) writeFileSync(knownPath, typeof known === 'string' ? known : JSON.stringify(known), { mode: 0o600 });
  if (settings !== undefined) writeFileSync(path, typeof settings === 'string' ? settings : JSON.stringify(settings), { mode: 0o600 });
  return { home, config, path, knownPath, env: { [homeKey]: home },
    text: () => existsSync(path) ? readFileSync(path, 'utf8') : undefined };
}

test('an unset choice becomes true and every other setting stays', async t => {
  const settings = { model: 'opus', enabledPlugins: { 'cairn-memory@cairn-memory': true },
    extraKnownMarketplaces: { other: { source: { source: 'github', repo: 'a/b' }, autoUpdate: false }, 'cairn-memory': { source } } };
  const p = profile(t, { settings });
  assert.equal(await turnOnPluginUpdates(p.env), 'on');
  settings.extraKnownMarketplaces['cairn-memory'].autoUpdate = true;
  assert.deepEqual(JSON.parse(p.text()), settings);
  const written = p.text();
  assert.equal(await turnOnPluginUpdates(p.env), 'on');
  assert.equal(p.text(), written, 'a second setup writes nothing');
  assert.deepEqual(readdirSync(p.config).sort(), ['plugins', 'settings.json'], 'no temporary file is left');
});

test('without a settings entry the source of the installed marketplace is used', async t => {
  for (const settings of [undefined, '', {}]) {
    const p = profile(t, { settings });
    assert.equal(await turnOnPluginUpdates(p.env), 'on');
    assert.deepEqual(JSON.parse(p.text()), { extraKnownMarketplaces: { 'cairn-memory': { source, autoUpdate: true } } });
  }
});

test('a choice that the person made stays, in either file', async t => {
  const chosen = value => ({ 'cairn-memory': { source, autoUpdate: value } });
  for (const [known, settings, state] of [
    [undefined, { extraKnownMarketplaces: chosen(false) }, 'off'],
    [chosen(false), undefined, 'off'],
    [chosen(false), { model: 'opus' }, 'off'],
    [chosen(true), undefined, 'on'],
    // The settings file decides when both have a value.
    [chosen(true), { extraKnownMarketplaces: chosen(false) }, 'off'],
  ]) {
    const p = profile(t, { ...(known && { known }), settings }), before = p.text();
    assert.equal(await turnOnPluginUpdates(p.env), state);
    assert.equal(p.text(), before);
  }
});

test('nothing is written or said where Claude Code never updates, or without our marketplace', async t => {
  for (const key of ['DISABLE_AUTOUPDATER', 'DISABLE_UPDATES', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']) {
    const p = profile(t);
    assert.equal(await turnOnPluginUpdates({ ...p.env, [key]: '1' }), undefined);
    assert.equal(p.text(), undefined);
    const inSettings = profile(t, { settings: { env: { [key]: '1' } } }), before = inSettings.text();
    assert.equal(await turnOnPluginUpdates(inSettings.env), undefined);
    assert.equal(inSettings.text(), before);
    assert.equal(await turnOnPluginUpdates({ ...profile(t).env, [key]: '0' }), 'on');
  }
  for (const known of [{}, { other: { source } }]) {
    const p = profile(t, { known });
    assert.equal(await turnOnPluginUpdates(p.env), undefined);
    assert.equal(p.text(), undefined);
  }
  assert.equal(await turnOnPluginUpdates({}), undefined);
});

test('CLAUDE_CONFIG_DIR is used instead of the home folder', async t => {
  const p = profile(t, { directory: 'elsewhere' });
  assert.equal(await turnOnPluginUpdates({ ...p.env, CLAUDE_CONFIG_DIR: p.config }), 'on');
  assert.equal(JSON.parse(p.text()).extraKnownMarketplaces['cairn-memory'].autoUpdate, true);
  assert.equal(existsSync(join(p.home, '.claude')), false);
});

test('a file that cannot be read safely stays as it is, and setup says so', async t => {
  for (const settings of ['{ "model": "opus", // mine\n}', '{ "env": { "A": "1" }, "env": { "B": "2" } }', '[]', { extraKnownMarketplaces: [] }, { extraKnownMarketplaces: { 'cairn-memory': 'x' } }]) {
    const p = profile(t, { settings }), before = p.text();
    assert.equal(await turnOnPluginUpdates(p.env), 'failed');
    assert.equal(p.text(), before);
  }
  const broken = profile(t, { known: '{' });
  assert.equal(await turnOnPluginUpdates(broken.env), 'failed');
  assert.equal(broken.text(), undefined);
  if (process.platform === 'win32') return;
  const linked = profile(t), target = join(linked.home, 'dotfiles.json');
  writeFileSync(target, '{}', { mode: 0o600 }); symlinkSync(target, linked.path);
  assert.equal(await turnOnPluginUpdates(linked.env), 'failed');
  assert.equal(readFileSync(target, 'utf8'), '{}');
  const shared = profile(t, { settings: {} }); chmodSync(shared.path, 0o666);
  assert.equal(await turnOnPluginUpdates(shared.env), 'failed');
  assert.equal(shared.text(), '{}');
});

test('an interrupted setup writes nothing', async t => {
  const p = profile(t);
  await assert.rejects(turnOnPluginUpdates(p.env, { signal: AbortSignal.abort() }));
  assert.equal(p.text(), undefined);
});

async function setup(t, { lang = 'en_US.UTF-8', autoUpdate, marketplace = true, language = 'en-US' } = {}) {
  const p = profile(t, marketplace ? { known: { 'cairn-memory': { source, ...(autoUpdate !== undefined && { autoUpdate }) } } } : { known: {} });
  const bin = join(p.home, 'bin'); mkdirSync(bin);
  const calls = join(p.home, 'calls.jsonl'), state = join(p.home, 'state.json'), harness = join(p.home, 'harness.mjs');
  writeFileSync(calls, ''); writeFileSync(state, '{}');
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}\n${readFileSync(new URL('./fake-claude.mjs', import.meta.url), 'utf8')}`, { mode: 0o755 });
  writeFileSync(harness, `import { main } from ${JSON.stringify(new URL('../lib/setup.mjs', import.meta.url).href)};
    process.exitCode = await main(process.argv.slice(2), { disableLocalMode: true, interactive: true, locale: ${JSON.stringify(language)},
      authOptions: { request: async () => ({ status: 404 }) },
      prompt: async (question, options) => options?.secret ? 'synthetic-plugin-updates-token' : '',
      browse: async () => { throw new Error('no browser in this test'); } });`);
  const child = spawn(process.execPath, [harness, 'setup', '--manual-token', '--no-browser', '--endpoint', 'http://127.0.0.1:9'], {
    cwd: p.home, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
    env: { LANG: lang, PATH: bin, HOME: p.home, FAKE_CALLS: calls, FAKE_STATE: state },
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', value => { output += value; });
  const code = await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
  assert.equal(code, 0, output);
  return { ...p, output: output.replace(/\s+/gu, ' ') };
}

test('setup turns updates on, says it once, and says how to turn them off', { skip: process.platform === 'win32' }, async t => {
  const on = await setup(t);
  assert.equal(JSON.parse(on.text()).extraKnownMarketplaces['cairn-memory'].autoUpdate, true);
  assert.equal(on.output.split('The plugin updates itself when there is a new version.').length, 2);
  assert.match(on.output, /choose Marketplaces → cairn-memory → Turn off auto-update\./u);
  const chinese = await setup(t, { lang: 'zh_TW.UTF-8', language: 'zh-TW' });
  assert.match(chinese.output.replaceAll(' ', ''), /外掛有新版時會自己更新。要關掉：/u);
});

test('setup keeps updates off for a person who turned them off', { skip: process.platform === 'win32' }, async t => {
  const off = await setup(t, { autoUpdate: false });
  assert.equal(off.text(), undefined);
  assert.match(off.output, /Automatic updates of the plugin are off\. Setup kept your choice\./u);
  const none = await setup(t, { marketplace: false });
  assert.equal(none.text(), undefined);
  assert.doesNotMatch(none.output, /updates itself|Automatic updates/u);
});
