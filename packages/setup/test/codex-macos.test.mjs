// The Codex hooks find the running Codex through /proc, so on macOS they save
// and recall nothing. Cloud setup and status must say so.
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fixture } from './clients.test.mjs';
import { messages, translator } from '../lib/messages.mjs';
import { opaqueProjectId } from '../runtime/integrations/client/pairing.mjs';

const library = process.env.CAIRN_SETUP_TEST_PACKAGE ?
  pathToFileURL(join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'lib/')) : new URL('../lib/', import.meta.url);
const flat = value => value.replace(/\s+/gu, '');
// The longest part of a message that is the same for every version, date or state.
const fixed = (key, lang) => flat(messages[key][lang]).split(/\{\w+\}/u).sort((a, b) => b.length - a.length)[0];

// The same installer, told that it runs on macOS.
async function onMacOS(f) {
  const directory = join(f.scratch, 'macos');
  await mkdir(directory);
  const load = name => JSON.stringify(new URL(name, library).href);
  for (const name of ['errors.mjs', 'transport.mjs']) await writeFile(join(directory, name), `export * from ${load(name)};\n`);
  await writeFile(join(directory, 'setup.mjs'), `import { main as setup } from ${load('setup.mjs')};
export const main = (argv, options) => setup(argv, { ...options, platform: 'darwin' });\n`);
  const module = pathToFileURL(join(directory, 'setup.mjs')).href;
  return async (args, choices) => {
    const result = await f.run({ args, choices, module });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return result.stdout;
  };
}

for (const lang of ['en', 'zh']) {
  const t = translator(lang);
  const says = (screen, key) => assert.ok(flat(screen).includes(flat(t(key))), `${key} is missing:\n${screen}`);
  const shows = (screen, key) => assert.ok(flat(screen).includes(fixed(key, lang)), `${key} is missing:\n${screen}`);
  const never = (screen, ...keys) => {
    for (const key of keys) assert.ok(!flat(screen).includes(fixed(key, lang)), `${key} is shown:\n${screen}`);
  };

  test(`on macOS, cloud setup and status do not say that Codex memory is on (${lang})`, async c => {
    const f = await fixture(c), run = await onMacOS(f);
    const setup = ['setup', '--lang', lang], codex = ['--client', 'codex', '--lang', lang];
    const setups = [await run(setup), await run(setup), await run(['setup', '--verbose', ...codex])];
    for (const screen of setups) {
      // The memory tools need their own sign-in, and there is nothing to allow in /hooks.
      says(screen, 'codex_macos_next');
      never(screen, 'next_both', 'next_codex', 'optional_mcp');
    }
    for (const screen of [...setups, await run(['status', '--lang', lang]), await run(['status', '--verbose', ...codex])]) {
      says(screen, 'codex_macos');
      never(screen, 'codex_hooks_ready', 'codex_hooks_updated', 'codex_exec_skipped', 'codex_exec_enabled', 'registered',
        'codex_prompt_recall_status', 'codex_last_capture_none', 'codex_automatic', 'codex_startup_gate');
    }
    // The text before the consent is about Claude Code.
    shows(setups[0], 'privacy_both');
    for (const settings of [['prompt-recall-on', ...codex], ['config', '--codex-capture-exec', 'on', ...codex], ['config', '--codex-capture-exec', 'off', ...codex]]) {
      const screen = await run(settings);
      for (const key of ['codex_macos', 'codex_macos_setting']) says(screen, key);
      never(screen, 'codex_prompt_recall_status', 'codex_exec_enabled', 'codex_exec_skipped');
    }
    const resumed = await run(['resume', ...codex]);
    says(resumed, 'codex_macos');
    assert.ok(resumed.includes(t('resume_done', { clients: 'Claude Code' })), resumed);
    // Claude Code does save on macOS, and it shares the pause switch and the memory ID.
    never(await run(['status', '--lang', lang]), 'pause_done', 'identity_reappeared');
    await run(['pause', ...codex]);
    const other = f.profileRoot;
    await mkdir(other, { recursive: true, mode: 0o700 });
    await opaqueProjectId(other, '/synthetic/project', { home: f.home });
    const status = await run(['status', '--lang', lang]);
    for (const key of ['codex_macos', 'pause_done', 'identity_reappeared']) says(status, key);
    // The memory tools are connected as before.
    assert.match(await readFile(join(f.codexHome, 'config.toml'), 'utf8'), /^\[mcp_servers\.cairn\]\nurl = "[^"]+\/api\/mcp"$/mu);
  });

  test(`on macOS, connecting only Codex does not promise that conversations are saved (${lang})`, async c => {
    const f = await fixture(c), run = await onMacOS(f), codex = ['--client', 'codex', '--lang', lang];
    const setup = await run(['setup', ...codex]);
    for (const key of ['codex_macos_privacy', 'codex_macos_next']) shows(setup, key);
    never(setup, 'privacy_codex', 'privacy_both');
    const resumed = await run(['resume', ...codex]);
    for (const key of ['codex_macos', 'codex_macos_setting']) says(resumed, key);
    never(resumed, 'resume_done');
  });

  test(`on macOS, tools that have a key need no other sign-in (${lang})`, async c => {
    const f = await fixture(c), run = await onMacOS(f), codex = ['--client', 'codex', '--lang', lang];
    for (const args of [['setup', '--manual-token', '--endpoint', f.server.endpoint, ...codex], ['setup', ...codex]]) {
      const screen = await run(args);
      says(screen, 'codex_restart');
      never(screen, 'codex_macos_next');
    }
  });

  test(`on macOS, a header that is no key is not taken for a sign-in (${lang})`, async c => {
    const f = await fixture(c), run = await onMacOS(f), setup = ['setup', '--client', 'codex', '--lang', lang];
    await run(setup);
    await appendFile(join(f.codexHome, 'config.toml'), '\n[mcp_servers.cairn.http_headers]\nAccept = "application/json"\n');
    for (const more of [[], ['--manual-token']]) says(await run([...setup, ...more]), 'codex_macos_next');
  });

  test(`on macOS, a Codex that cannot be verified is not blamed on its version (${lang})`, async c => {
    const f = await fixture(c, { qualified: false }), run = await onMacOS(f);
    const setup = ['setup', '--lang', lang];
    const declined = await run(setup, { claude: 'n', codex: 'n' });
    says(declined, 'codex_macos');
    // Only the memory tools: there is no hook to allow.
    const tools = await run(setup, { claude: 'n' });
    says(tools, 'codex_macos');
    says(tools, 'codex_restart');
    const claude = await run(setup);
    says(claude, 'codex_macos_skipped');
    const status = await run(['status', '--client', 'codex', '--lang', lang]);
    says(status, 'codex_macos');
    await f.setCodexState({ old: true });
    const old = await run(['status', '--client', 'codex', '--lang', lang]);
    says(old, 'codex_macos');
    says(old, 'codex_update_required');
    for (const screen of [declined, claude, status, tools, old]) never(screen, 'codex_setup_skipped', 'codex_fallback_disclosure',
      'codex_automatic', 'codex_format_pending', 'codex_format_unavailable', 'codex_format_changed', 'not_installed', 'next_codex');
  });
}

// Codex keeps saving while Cairn cannot check it. No screen may say that automatic memory is off.
test('every screen says that a Codex that cannot be checked keeps saving', { skip: process.platform === 'darwin' }, async c => {
  const f = await fixture(c);
  const run = async (...args) => {
    const result = await f.run({ args });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  await run('setup', '--client', 'codex');
  // It passed its check and does not answer now. A dry run knows of that check too.
  await f.setCodexState({ failSchema: true });
  for (const args of [['setup', '--client', 'codex', '--dry-run'], ['status', '--client', 'codex']])
    assert.doesNotMatch(await run(...args), /has\s+not\s+been\s+checked/u);
  // Codex updated itself, and the new program does not answer either.
  await appendFile(join(f.bin, 'codex'), '\n// another program\n');
  const signIns = () => f.server.requests.filter(({ route }) => route === 'device-authorizations').length, before = signIns();
  // Without a client, setup signs in once more, for both tools, and leaves the hooks of Codex as they are.
  for (const args of [['setup', '--client', 'codex', '--dry-run'], ['setup', '--client', 'codex'], ['status', '--client', 'codex'],
    ['setup', '--endpoint', f.server.endpoint]]) {
    const screen = await run(...args);
    assert.match(screen, /has not been checked yet\.\s+Conversations\s+are\s+saved\s+as\s+usual/u);
    assert.doesNotMatch(screen, /memory\s+is\s+(?:paused|off)|does\s+not\s+support\s+automatic\s+memory|only\s+manual\s+memory/u);
  }
  assert.equal(signIns(), before + 1, 'The test server did not get this sign-in');
});
