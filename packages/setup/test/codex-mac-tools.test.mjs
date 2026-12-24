// On macOS, whoever had only the memory tools in Codex was told that nothing is saved by itself.
// Setup asks before that changes, however it is run, and a no leaves everything as it is.
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { messages } from '../lib/messages.mjs';
import { screen } from '../lib/output.mjs';

// The tests beside this fixture run with the others of setup, not here.
process.env.CAIRN_SETUP_TEST_GROUP ??= 'hosted';
const { fixture } = await import('./clients.test.mjs');
const library = process.env.CAIRN_SETUP_TEST_PACKAGE ?
  pathToFileURL(join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'lib/')) : new URL('../lib/', import.meta.url);
const flat = value => value.replace(/\s+/gu, '');
// The part of a message in front of its first value.
const fixed = (key, lang) => flat(messages[key][lang]).split('{')[0];

// The same installer, told that it runs on another system. The question that only macOS has gets its own answer.
async function installer(f, platform) {
  const directory = join(f.scratch, platform), load = file => JSON.stringify(new URL(file, library).href);
  await mkdir(directory);
  for (const file of ['errors.mjs', 'transport.mjs']) await writeFile(join(directory, file), `export * from ${load(file)};\n`);
  await writeFile(join(directory, 'setup.mjs'), `import { writeSync } from 'node:fs';
import { messages } from ${load('messages.mjs')};
import { main as setup } from ${load('setup.mjs')};
const { start = '' } = JSON.parse(process.env.TEST_CHOICES);
export const main = (argv, options) => setup(argv, { ...options, platform: ${JSON.stringify(platform)}, prompt: async (question, ...more) => {
  if (!Object.values(messages.codex_macos_start).includes(question)) return options.prompt(question, ...more);
  writeSync(1, JSON.stringify({ prompt: question }) + '\\n');
  return start;
} });\n`);
  const module = pathToFileURL(join(directory, 'setup.mjs')).href;
  return async (args, choices) => {
    const result = await f.run({ args, choices, module });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return { screen: result.stdout, prompts: result.prompts.map(({ prompt }) => prompt) };
  };
}
// What setup left for Codex from npm on macOS, before it knew that system.
async function toolsAlone(f) {
  await mkdir(f.codexHome, { recursive: true, mode: 0o700 });
  await writeFile(join(f.codexHome, 'config.toml'), `[mcp_servers.cairn]\nurl = "${f.server.endpoint}/api/mcp"\n` +
    '[mcp_servers.cairn.http_headers]\nAuthorization = "Bearer synthetic-tools-only"\n', { mode: 0o600 });
}
const missing = path => assert.rejects(stat(path), { code: 'ENOENT' });

for (const lang of ['en', 'zh']) for (const [which, only, claude, question] of [
  ['setup for Codex alone', ['--client', 'codex'], false, 'codex_macos_start'],
  ['setup that finds Codex alone', [], false, 'codex_macos_start'],
  // Sharing the memory of Claude Code is a question of its own.
  ['setup that finds Claude Code, too', [], true, 'connect_codex_shared'],
]) {
  const args = ['setup', ...only, '--lang', lang];
  const prepared = async (c, platform) => {
    const f = await fixture(c, { claude });
    // Claude Code is connected before.
    if (claude) await (await installer(f, 'before-' + platform))(['setup', '--client', 'claude', '--lang', lang], {});
    await toolsAlone(f);
    return { f, run: await installer(f, platform), config: join(f.codexHome, 'config.toml') };
  };

  test(`on macOS, ${which} asks whoever had only the memory tools before Codex conversations are saved (${lang})`, async c => {
    const { f, run, config } = await prepared(c, 'darwin'), before = await readFile(config, 'utf8');
    for (const refused of [{ codex: 'no' }, { codex: 'no', start: 'n' }]) {
      const { screen, prompts } = await run(args, refused);
      for (const key of ['codex_macos_new', 'privacy_codex']) assert.ok(flat(screen).includes(fixed(key, lang)), `${key}\n${screen}`);
      assert.ok(prompts.includes(messages[question][lang]), screen);
      assert.equal(await readFile(config, 'utf8'), before);
      await missing(f.installation);
      await missing(join(f.codexHome, 'hooks.json'));
    }
    const { screen, prompts } = await run(args, { codex: 'yes', start: 'y' });
    assert.ok(prompts.includes(messages[question][lang]), screen);
    assert.ok(flat(screen).includes(fixed('codex_hooks_ready', lang)), screen);
    assert.equal(JSON.parse(await readFile(f.installation, 'utf8')).enabled, true);
    // It is on now, so nobody is asked again.
    const again = await run(args, { codex: 'no', start: 'n' });
    assert.ok(!flat(again.screen).includes(fixed('codex_macos_new', lang)), again.screen);
    assert.ok(!again.prompts.includes(messages[question][lang]), again.screen);
  });

  test(`on Linux, ${which} says nothing about macOS (${lang})`, { skip: process.platform === 'darwin' }, async c => {
    const { run } = await prepared(c, 'linux'), { screen, prompts } = await run(args, { codex: 'yes' });
    assert.ok(!flat(screen).includes(fixed('codex_macos_new', lang)), screen);
    assert.ok(!prompts.includes(messages.codex_macos_start[lang]), screen);
    assert.ok(flat(screen).includes(fixed('codex_hooks_ready', lang)), screen);
  });
}

// Bytes are read there in the code page of the computer.
test('a Windows terminal gets characters from setup, not bytes', t => {
  const was = Object.getOwnPropertyDescriptor(process, 'platform'), terminal = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'), shown = [];
  t.after(() => { Object.defineProperty(process, 'platform', was); terminal ? Object.defineProperty(process.stdout, 'isTTY', terminal) : delete process.stdout.isTTY; });
  Object.defineProperty(process, 'platform', { ...was, value: 'win32' }); Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  t.mock.method(process.stdout, 'write', text => { shown.push(text); return true; }); screen('✓ 自動記憶\n', () => assert.fail('bytes')); process.stdout.write.mock.restore();
  assert.deepEqual(shown, ['✓ 自動記憶\n']);
  // Every other system, and a file or a pipe on Windows, gets the line at once.
  const bytes = []; Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true }); screen('✓\n', (to, text) => bytes.push(to, text)); assert.deepEqual(bytes, [1, '✓\n']);
});
