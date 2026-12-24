// On macOS, automatic memory for Codex works as it does elsewhere. An installation from
// before that has hooks that save nothing there, and setup said so: until setup runs again
// every screen says it, and setup asks before it starts.
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fixture } from './clients.test.mjs';
import { messages, translator } from '../lib/messages.mjs';
import { opaqueProjectId } from '../runtime/integrations/client/pairing.mjs';

const library = process.env.CAIRN_SETUP_TEST_PACKAGE ?
  pathToFileURL(join(process.env.CAIRN_SETUP_TEST_PACKAGE, 'lib/')) : new URL('../lib/', import.meta.url);
const flat = value => value.replace(/\s+/gu, '');
// The longest part of a message that is the same for every version, date or state.
const fixed = (key, lang) => {
  const part = flat(messages[key][lang]).split(/\{\w+\}/u).sort((a, b) => b.length - a.length)[0];
  assert.ok(part.length > 3, `${key} has no words of its own`);
  return part;
};

// The same installer with a part of its surroundings replaced.
async function installer(f, name, source) {
  const directory = join(f.scratch, name);
  await mkdir(directory);
  const load = file => JSON.stringify(new URL(file, library).href);
  // The part comes first: whatever is loaded before it stays as it is.
  for (const [file, word] of [['errors.mjs', 'SetupError'], ['transport.mjs', 'requestJSON']]) await writeFile(join(directory, file), `export const { ${word} } = await import(${load(file)});\n`);
  await writeFile(join(directory, 'setup.mjs'), source(load));
  const module = pathToFileURL(join(directory, 'setup.mjs')).href;
  return async (args, choices, code = 0) => {
    const result = await f.run({ args, choices, module });
    assert.equal(result.code, code, result.stdout + result.stderr);
    return { screen: result.stdout, prompts: result.prompts.map(({ prompt }) => prompt) };
  };
}
// It is told that it runs on macOS, and answers the question that only macOS has.
const onMacOS = f => installer(f, 'macos', load => `import { writeSync } from 'node:fs';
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
// Codex passes its first check. From the question about it on, no check of it finishes.
const checkedOnce = f => installer(f, 'once', load => `import { readFileSync, writeFileSync } from 'node:fs';
import { main as setup } from ${load('setup.mjs')};
const path = ${JSON.stringify(join(f.scratch, 'codex.json'))};
export const main = (argv, options) => setup(argv, { ...options, prompt: async (question, ...more) => {
  if (/Codex/u.test(question)) writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), failSchema: true }));
  return options.prompt(question, ...more);
} });\n`);
// Codex does not pass the first check, although it could. The second one is real.
const checkedLater = f => installer(f, 'later', load => `import { setupCodex } from ${load('codex.mjs')};
import { main as setup } from ${load('setup.mjs')};
export const main = (argv, options) => setup(argv, { ...options,
  inspectCodex: async context => ({ ...await setupCodex(context), qualified: false }) });\n`);
// What an earlier installer left: hooks whose program does not know macOS.
async function fromBefore(f) {
  const { runtime } = JSON.parse(await readFile(f.installation, 'utf8'));
  await rm(join(runtime, 'integrations/codex/running-host-darwin.mjs'));
}
// An earlier version of Cairn left entries that name its own folder.
async function earlierRuntime(f) {
  const config = JSON.parse(await readFile(f.installation, 'utf8')), hooks = join(f.codexHome, 'hooks.json');
  const runtime = join(dirname(config.runtime), '0.0.1-' + 'a'.repeat(64));
  await rename(config.runtime, runtime);
  await writeFile(hooks, (await readFile(hooks, 'utf8')).replaceAll(config.runtime, runtime));
  await writeFile(f.installation, JSON.stringify({ ...config, runtime }));
  return runtime;
}
const files = async f => Promise.all([f.installation, join(f.codexHome, 'hooks.json'), join(f.codexHome, 'config.toml')].map(path => readFile(path, 'utf8')));
const toolsConnected = async f => assert.match(await readFile(join(f.codexHome, 'config.toml'), 'utf8'), /^\[mcp_servers\.cairn\]\nurl = "[^"]+\/api\/mcp"$/mu);

for (const lang of ['en', 'zh']) {
  const t = translator(lang), start = messages.codex_macos_start[lang];
  const shows = (screen, ...keys) => {
    for (const key of keys) assert.ok(flat(screen).includes(fixed(key, lang)), `${key} is missing:\n${screen}`);
  };
  const never = (screen, ...keys) => {
    for (const key of keys) assert.ok(!flat(screen).includes(fixed(key, lang)), `${key} is shown:\n${screen}`);
  };
  const waiting = ['codex_macos', 'codex_macos_new', 'codex_macos_setting'];
  const working = ['codex_hooks_policy', 'codex_last_capture_none', 'codex_hooks_trust'];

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
      await toolsConnected(f);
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
      // Whether runs by programs are saved needs the new program. Until then nothing is changed.
      const { runtime } = JSON.parse(await readFile(f.installation, 'utf8'));
      await appendFile(join(runtime, 'manifest.json'), '\n');
      const before = await files(f);
      for (const setting of ['on', 'off']) {
        const { screen } = await run(['config', '--codex-capture-exec', setting, ...codex], {}, 2);
        shows(screen, 'codex_macos', 'exec_runtime_update_required');
        assert.ok(flat(screen).includes(flat(`setup --client codex --codex-capture-exec ${setting}`)), screen);
        never(screen, 'codex_exec_enabled', 'codex_exec_skipped', 'codex_macos_setting');
        assert.deepEqual(await files(f), before);
      }
      await toolsConnected(f);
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
    // By then this version has passed, so no screen says that it has not. Once more: with the tools there.
    for (const more of ['codex_restart', 'codex_credential_kept']) {
      const fresh = await toolsOnly();
      nothingStarted(fresh);
      shows(fresh, more, 'codex_automatic_ready', 'codex_explicit_only');
      never(fresh, 'codex_automatic');
      await assert.rejects(stat(f.installation), { code: 'ENOENT' });
    }
    await rm(join(f.codexHome, 'config.toml'));
    await run(setup);
    // It is on already: it goes on without that check, and nobody is asked for less.
    const on = await run(setup, { unchecked: true });
    assert.ok(!on.prompts.includes(t('connect_codex_mcp')));
    shows(on.screen, 'codex_format_unchecked');
    never(on.screen, 'codex_automatic', 'codex_automatic_ready', 'codex_fallback_disclosure', ...waiting);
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

// The count itself has its own tests. Here two programs are counted.
for (const lang of ['en', 'zh']) test(`on macOS, status says how many open Codex programs an update has left behind (${lang})`, async c => {
  const f = await fixture(c, { claude: false }), shown = screen => flat(screen).includes(flat(translator(lang)('codex_replaced', { count: 2 })));
  const run = await installer(f, 'updated', load => `import { registerHooks } from 'node:module';
const darwin = new URL('../runtime/integrations/codex/running-host-darwin.mjs', ${load('setup.mjs')}).href;
registerHooks({ load: (url, context, next) => url === darwin ? { format: 'module', shortCircuit: true,
  source: 'export * from ' + JSON.stringify(darwin + '?original') + '; export const countReplaced = async () => 2;' } : next(url, context) });
const { main: setup } = await import(${load('setup.mjs')});
export const main = (argv, options) => setup(argv, { ...options, platform: argv.includes('--verbose') ? 'linux' : 'darwin' });\n`);
  await run(['setup', '--lang', lang]);
  assert.equal(shown((await run(['status', '--lang', lang])).screen), true);
  assert.equal(shown((await run(['status', '--verbose', '--lang', lang])).screen), false, 'only macOS has this');
});

// The last lines of setup follow from what this run has written, for each tool.
for (const lang of ['en', 'zh']) {
  const lines = ['done_shared', 'next_both', 'next_reopen', 'claude_restart', 'next_codex', 'optional_mcp'], setup = ['setup', '--lang', lang];
  // In the order in which they stand on the screen.
  const ends = (screen, ...keys) => assert.deepEqual(lines.map(key => [flat(screen).indexOf(fixed(key, lang)), key])
    .filter(([place]) => place !== -1).sort(([a], [b]) => a - b).map(([, key]) => key), keys, screen);
  const normal = f => installer(f, 'normal', load => `export { main } from ${load('setup.mjs')};\n`);
  const linux = { skip: process.platform === 'darwin' };

  test(`setup of both tools ends with what both need, and only with a reopening when nothing is new (${lang})`, linux, async c => {
    const f = await fixture(c), run = await normal(f);
    ends((await run(setup)).screen, 'done_shared', 'next_both', 'optional_mcp');
    ends((await run(setup)).screen, 'done_shared', 'next_reopen');
    // Codex asks about entries that are new.
    await earlierRuntime(f);
    ends((await run(setup)).screen, 'done_shared', 'next_both');
    ends((await run(setup)).screen, 'done_shared', 'next_reopen');
  });

  test(`setup promises nothing about Codex when its second check does not finish (${lang})`, linux, async c => {
    const both = await fixture(c), one = await fixture(c, { claude: false });
    const { screen } = await (await checkedOnce(both))(setup);
    assert.ok(flat(screen).includes(fixed('codex_automatic', lang)), screen);
    assert.ok(!flat(screen).includes(fixed('codex_automatic_ready', lang)), screen);
    ends(screen, 'claude_restart');
    ends((await (await checkedOnce(one))(setup)).screen);
    for (const f of [both, one]) await assert.rejects(stat(f.installation), { code: 'ENOENT' });
  });

  test(`setup names the entries of Codex when only its second check passes (${lang})`, linux, async c => {
    const f = await fixture(c, { claude: false });
    await (await normal(f))(setup);
    // Hooks that wait until this Codex has passed its check.
    const program = join(await earlierRuntime(f), 'integrations/codex/qualification.mjs');
    await writeFile(program, (await readFile(program, 'utf8')).replaceAll('savingAllowed', 'another'));
    ends((await (await checkedLater(f))(setup)).screen, 'next_codex', 'optional_mcp');
  });

  test(`on macOS, setup sends nobody to a Claude Code plugin that is turned off (${lang})`, async c => {
    const f = await fixture(c), run = await onMacOS(f);
    await run(setup);
    await f.setClaudeState({ ...await f.claudeState(), disabled: true });
    const { screen } = await run(setup);
    assert.ok(flat(screen).includes(fixed('plugin_disabled', lang)), screen);
    ends(screen, 'next_codex');
    const alone = await fixture(c, { codex: false }), again = await onMacOS(alone);
    await again(setup);
    await alone.setClaudeState({ ...await alone.claudeState(), disabled: true });
    ends((await again(setup)).screen);
  });

  test(`setup ends with the repair when the memory tools in Codex need one (${lang})`, linux, async c => {
    const f = await fixture(c, { claude: false, qualified: false }), run = await normal(f);
    await mkdir(f.codexHome, { recursive: true, mode: 0o700 });
    await writeFile(join(f.codexHome, 'config.toml'), `[mcp_servers.cairn]\nurl = "${f.server.endpoint}/api/mcp"\nenabled = false\n`, { mode: 0o600 });
    const { screen } = await run(setup);
    ends(screen);
    assert.ok(!flat(screen).includes(fixed('codex_explicit_only', lang)), screen);
    assert.ok(flat(screen).endsWith(fixed('codex_repair', lang)), screen);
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
});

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
