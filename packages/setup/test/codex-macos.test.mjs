// On macOS, automatic memory for Codex works as it does elsewhere. An installation from
// before that has hooks that save nothing there, and setup said so: until setup runs again
// every screen says it, and setup asks before it starts.
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fixture } from './clients.test.mjs';
import { messages, translator } from '../lib/messages.mjs';
import { opaqueProjectId } from '../runtime/integrations/client/pairing.mjs';
import { forgetFailedChecks, markFailedCheck, noFailedCheck, recordQualificationAttempt } from '../runtime/integrations/codex/installed-state.mjs';
import { binaryIdentity } from '../runtime/integrations/codex/qualification.mjs';

const library = process.env.CAIRN_SETUP_TEST_PACKAGE ?
  pathToFileURL(join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'lib/')) : new URL('../lib/', import.meta.url);
const flat = value => value.replace(/\s+/gu, '');
// The longest part of a message that is the same for every version, date or state.
const fixed = (key, lang) => flat(messages[key][lang]).split(/\{\w+\}/u).sort((a, b) => b.length - a.length)[0];

// The same installer, told that it runs on macOS. It answers the question that only macOS has.
async function onMacOS(f) {
  const directory = join(f.scratch, 'macos');
  await mkdir(directory);
  const load = name => JSON.stringify(new URL(name, library).href);
  for (const name of ['errors.mjs', 'transport.mjs']) await writeFile(join(directory, name), `export * from ${load(name)};\n`);
  await writeFile(join(directory, 'setup.mjs'), `import { writeSync } from 'node:fs';
import { messages } from ${load('messages.mjs')};
import { setupCodex } from ${load('codex.mjs')};
import { main as setup } from ${load('setup.mjs')};
const choices = JSON.parse(process.env.TEST_CHOICES);
export const main = (argv, options) => setup(argv, { ...options, platform: 'darwin',
  ...(choices.unchecked ? { inspectCodex: async context => ({ ...await setupCodex(context), qualified: false }) } : {}), prompt: async (question, ...more) => {
  if (!Object.values(messages.codex_macos_start).includes(question)) return options.prompt(question, ...more);
  writeSync(1, JSON.stringify({ prompt: question }) + '\\n');
  return choices.start ?? '';
} });\n`);
  const module = pathToFileURL(join(directory, 'setup.mjs')).href;
  return async (args, choices) => {
    const result = await f.run({ args, choices, module });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return { screen: result.stdout, prompts: result.prompts.map(({ prompt }) => prompt) };
  };
}
// What an earlier installer left: hooks whose program does not know macOS.
async function fromBefore(f) {
  const { runtime } = JSON.parse(await readFile(f.installation, 'utf8'));
  await rm(join(runtime, 'integrations/codex/running-host-darwin.mjs'));
}
const files = async f => Promise.all([f.installation, join(f.codexHome, 'hooks.json'), join(f.codexHome, 'config.toml')].map(path => readFile(path, 'utf8')));

for (const lang of ['en', 'zh']) {
  const t = translator(lang), start = messages.codex_macos_start[lang];
  const shows = (screen, ...keys) => {
    for (const key of keys) assert.ok(flat(screen).includes(fixed(key, lang)), `${key} is missing:\n${screen}`);
  };
  const never = (screen, ...keys) => {
    for (const key of keys) assert.ok(!flat(screen).includes(fixed(key, lang)), `${key} is shown:\n${screen}`);
  };
  const waiting = ['codex_macos', 'codex_macos_new', 'codex_macos_setting'];
  const working = ['codex_hooks_status', 'codex_hooks_policy', 'codex_last_capture_none', 'codex_hooks_trust'];

  for (const only of [false, true]) {
    const codex = ['--client', 'codex', '--lang', lang], setup = ['setup', ...(only ? codex : ['--lang', lang])];
    const which = `${only ? 'only Codex' : 'both tools'}, ${lang}`;

    test(`on macOS, cloud setup turns on automatic memory for Codex (${which})`, async c => {
      const f = await fixture(c, { claude: !only }), run = await onMacOS(f);
      const first = await run(setup);
      shows(first.screen, only ? 'privacy_codex' : 'privacy_both', 'codex_hooks_ready', 'codex_exec_skipped', only ? 'next_codex' : 'next_both', 'optional_mcp');
      const status = await run(['status', '--lang', lang]);
      shows(status.screen, ...working);
      const again = await run(setup);
      shows(again.screen, 'codex_hooks_updated');
      for (const { screen, prompts } of [first, status, again]) {
        never(screen, ...waiting);
        assert.ok(!prompts.includes(start));
      }
    });

    test(`on macOS, setup asks before Codex conversations are saved, when an earlier one said that they are not (${which})`, async c => {
      const f = await fixture(c, { claude: !only }), run = await onMacOS(f);
      await run(setup);
      await fromBefore(f);
      const before = await files(f);
      for (const answer of [undefined, 'n']) {
        const { screen, prompts } = await run(setup, { start: answer });
        shows(screen, 'codex_macos_new', 'privacy_codex');
        never(screen, 'codex_connected', 'codex_hooks_updated', 'next_both', 'next_codex');
        assert.ok(prompts.includes(start));
        assert.deepEqual(await files(f), before);
        const status = await run(['status', '--lang', lang]);
        shows(status.screen, 'codex_macos');
        never(status.screen, ...working);
      }
      const { screen, prompts } = await run(setup, { start: 'y' });
      shows(screen, 'codex_macos_new', 'privacy_codex', 'codex_hooks_updated', only ? 'next_codex' : 'next_both');
      assert.ok(prompts.includes(start));
      const status = await run(['status', '--lang', lang]);
      shows(status.screen, ...working);
      never(status.screen, ...waiting);
    });

    test(`on macOS, a setting says that it does nothing before setup runs again (${which})`, async c => {
      const f = await fixture(c, { claude: !only }), run = await onMacOS(f), resumed = clients => t('resume_done', { clients });
      await run(setup);
      const normal = (await run(['resume', ...codex])).screen;
      assert.ok(normal.includes(resumed(only ? 'Codex' : t('shared_clients'))), normal);
      never(normal, ...waiting);
      await fromBefore(f);
      const on = (await run(['prompt-recall-on', ...codex])).screen;
      shows(on, 'codex_macos', 'codex_macos_setting');
      never(on, 'codex_prompt_recall_status');
      const resume = (await run(['resume', ...codex])).screen;
      shows(resume, 'codex_macos');
      // Claude Code does save on macOS, and it shares the pause switch.
      if (only) shows(resume, 'codex_macos_setting');
      else assert.ok(resume.includes(resumed('Claude Code')), resume);
    });
  }

  test(`on macOS, before setup runs again, status still names what Claude Code shares with Codex (${lang})`, async c => {
    const f = await fixture(c), run = await onMacOS(f), status = async () => (await run(['status', '--lang', lang])).screen;
    await run(['setup', '--lang', lang]);
    await fromBefore(f);
    never(await status(), 'pause_done', 'identity_reappeared');
    await run(['pause', '--client', 'codex', '--lang', lang]);
    await mkdir(f.profileRoot, { recursive: true, mode: 0o700 });
    await opaqueProjectId(f.profileRoot, '/synthetic/project', { home: f.home });
    shows(await status(), 'codex_macos', 'pause_done', 'identity_reappeared');
  });

  // The check of Codex gives no answer when setup asks, and passes a moment later.
  test(`agreeing to the memory tools alone never starts automatic memory (${lang})`, async c => {
    const f = await fixture(c, { claude: false }), run = await onMacOS(f), setup = ['setup', '--lang', lang];
    const toolsOnly = async () => {
      const { screen, prompts } = await run(setup, { unchecked: true });
      assert.ok(prompts.includes(t('connect_codex_mcp')));
      assert.ok(!prompts.includes(start));
      return screen;
    };
    const nothingStarted = screen => never(screen, 'codex_hooks_ready', 'codex_hooks_updated', 'next_codex');
    const fresh = await toolsOnly();
    nothingStarted(fresh);
    shows(fresh, 'codex_restart', 'codex_automatic');
    await assert.rejects(stat(f.installation), { code: 'ENOENT' });
    await rm(join(f.codexHome, 'config.toml'));
    await run(setup);
    // It is on already: it stays on, and no screen says that it is off.
    const on = await toolsOnly();
    shows(on, 'codex_hooks_updated', 'next_codex');
    never(on, 'codex_automatic', ...waiting);
    shows((await run(['status', '--lang', lang])).screen, ...working);
    await fromBefore(f);
    const before = await files(f);
    nothingStarted(await toolsOnly());
    assert.deepEqual(await files(f), before);
    shows((await run(['status', '--lang', lang])).screen, 'codex_macos');
  });

  test(`on macOS, a Codex version that has not been verified is told so (${lang})`, async c => {
    const f = await fixture(c, { qualified: false }), run = await onMacOS(f);
    const { screen } = await run(['setup', '--lang', lang]);
    shows(screen, 'codex_setup_skipped');
    never(screen, ...waiting);
  });
}

// Setup asks the program itself. Without an answer, what this program has passed before still holds.
test('a check of Codex that does not finish takes nothing back', { skip: process.platform === 'darwin' }, async c => {
  const f = await fixture(c), run = async () => {
    const result = await f.run();
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return flat(result.stdout);
  };
  const has = (screen, key) => screen.includes(fixed(key, 'en'));
  await run();
  await f.setCodexState({ failSchema: true });
  const same = await run();
  assert.ok(has(same, 'codex_hooks_updated'), same);
  for (const key of ['codex_setup_skipped', 'codex_fallback_disclosure', 'codex_automatic']) assert.ok(!has(same, key), same);
  await appendFile(join(f.bin, 'codex'), '\n// another program\n');
  const other = await run();
  assert.ok(has(other, 'codex_setup_skipped'), other);
  assert.ok(!has(other, 'codex_hooks_updated'), other);
});

// After a check of Codex without a pass, a screen has said that memory is paused.
test('setup starts without the earlier checks of Codex, and every screen keeps its own', { skip: process.platform === 'darwin' }, async c => {
  const f = await fixture(c), directory = join(f.codexHome, 'cairn'), installation = join(directory, 'installation.json');
  const run = async (...args) => {
    const result = await f.run({ args: [...args, '--client', 'codex'] });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const old = { identity: 'a'.repeat(64) }, history = join(directory, 'codex-qualification-attempt.json');
  await run('setup');
  await recordQualificationAttempt(installation, old);
  assert.equal(await markFailedCheck(installation, old), true);
  await stat(history);
  await run('setup');
  await assert.rejects(stat(history), { code: 'ENOENT' });
  assert.equal(await noFailedCheck(installation, old), true);
  // Codex updated itself, and the new program does not answer.
  await appendFile(join(f.bin, 'codex'), '\n// another program\n');
  await f.setCodexState({ failSchema: true });
  const host = { identity: await binaryIdentity(join(f.bin, 'codex')) };
  assert.match(await run('setup', '--dry-run'), /memory is paused/u);
  assert.equal(await noFailedCheck(installation, host), true);
  assert.match(await run('status'), /memory is paused/u);
  assert.equal(await noFailedCheck(installation, host), false);
  // Setup of both tools looks at the program itself and leaves the installed hooks as they are.
  await forgetFailedChecks(installation);
  assert.equal(await noFailedCheck(installation, host), true);
  const both = await f.run();
  assert.equal(both.code, 0, both.stdout + both.stderr);
  assert.match(both.stdout, /does not support automatic memory/u);
  assert.equal(await noFailedCheck(installation, host), false);
});
