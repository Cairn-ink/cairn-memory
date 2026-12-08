import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { withInstalledMcp } from '../../../tools/testing/local-cutover-keyed-fixture.mjs';
import { parseOptions } from '../lib/options.mjs';
import { main } from '../lib/setup.mjs';
import { readDescriptor, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { claude, confirm, launch, legacyFixture, operator, prepare, providerFixture, readJSON, setup } from './local-cutover-fix-support.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 180_000 };
const flag = '--agree-card-embeddings';
const en = { sentence: 'If you agree, Cairn may send card text', question: 'Agree? (y/N) ',
  hint: 'To agree, rerun setup --local with --agree-card-embeddings.', key: flag + ' needs OPENAI_API_KEY.' };
const zh = { sentence: '如果你同意，Cairn 會將卡片文字', question: '同意嗎？(y/N) ',
  hint: '要同意，請加上 --agree-card-embeddings 再執行一次 setup --local。',
  key: '使用 --agree-card-embeddings 需要設定 OPENAI_API_KEY。' };

function version(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('PRAGMA user_version').get().user_version; }
  finally { db.close(); }
}

function files(f) {
  const descriptor = readJSON(join(f.root, 'installation.json'));
  const cutover = descriptor.migration.cutover;
  const directory = join(f.root, '.cutover-' + cutover.id);
  return { consent: join(directory, 'provider-consent.json'), fence: join(directory, 'repair.json'),
    intent: join(directory, 'sqlite-v9-to-v10.json'),
    text: version => JSON.stringify({ version, owner: descriptor.ownerId, project: descriptor.projectId,
      profile: 'openai-baseline-v' + version }) + '\n' };
}

async function activeV9(t, { v1 = true } = {}) {
  const f = await legacyFixture(t);
  operator(f, prepare);
  operator(f, confirm);
  const target = claude(f).args[2];
  const db = new DatabaseSync(target);
  try { db.exec('DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance; DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9'); }
  finally { db.close(); }
  const paths = files(f);
  if (v1) writeFileSync(paths.consent, paths.text(1), { mode: 0o600 });
  return { f, target, ...paths };
}

function guard(f) {
  const trace = join(f.parent, 'provider-posts');
  const preload = join(f.parent, 'count-provider.mjs');
  writeFileSync(preload, `
import { appendFileSync } from 'node:fs';
globalThis.fetch = () => {
  appendFileSync(${JSON.stringify(trace)}, 'unexpected POST\\n');
  return Response.error();
};
`, { mode: 0o600 });
  return { preload, assertNoPosts: () => assert.equal(existsSync(trace), false) };
}

function run(f, { lang = 'en', args = setup, keyed = true, interactive = false, answer, beforeQuestion,
  preload, code = 0 } = {}) {
  const script = join(f.parent, 'setup-agreement.mjs');
  const entry = new URL('../lib/setup.mjs', import.meta.url).href;
  writeFileSync(script, `
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { ask, main } from ${JSON.stringify(entry)};
const questionText = ${JSON.stringify((lang === 'en' ? en : zh).question)};
process.exitCode = await main(process.argv.slice(2), {
  interactive: ${interactive},
  async prompt(question, options) {
    if (question !== questionText) throw new Error('Unexpected question: ' + question);
    console.log('QUESTION ' + JSON.stringify(question));
    for (const path of ${JSON.stringify([join(f.root, '.setup.lock'), ...beforeQuestion ?? []])}) {
      assert.equal(existsSync(path), false, 'Held during prompt: ' + path);
    }
    const input = new PassThrough();
    const output = new PassThrough();
    const answer = ${JSON.stringify(answer)};
    setImmediate(() => input.end(answer === undefined ? undefined : answer + '\\n'));
    return ask(question, { ...options, input, output });
  }
});
`, { mode: 0o600 });
  const result = launch(f, script, [...args, '--lang', lang],
    { env: keyed ? { OPENAI_API_KEY: providerFixture } : {}, preload });
  assert.equal(result.status, code, result.stdout + result.stderr);
  return result.stdout;
}

function messages(output, lang, { disclosure = true, prompt = false, hint = false, key = false } = {}) {
  const words = lang === 'en' ? en : zh;
  assert.equal(output.split(words.sentence).length - 1, Number(disclosure), output);
  const question = 'QUESTION ' + JSON.stringify(words.question);
  assert.equal(output.split(question).length - 1, Number(prompt), output);
  if (prompt) assert.ok(output.indexOf(words.sentence) < output.indexOf(question));
  assert.equal(output.split('\n').filter(line => line === words.hint).length, Number(hint), output);
  assert.equal(output.split('\n').filter(line => line === words.key).length, Number(key), output);
}

for (const row of [
  { label: 'interactive y', lang: 'en', interactive: true, answer: 'y', desired: 2, question: true },
  { label: 'interactive trimmed yes', lang: 'zh', interactive: true, answer: ' YES ', desired: 2, question: true },
  { label: 'interactive N', lang: 'zh', interactive: true, answer: 'N', desired: 1, question: true },
  { label: 'interactive empty', lang: 'en', interactive: true, answer: '', desired: 1, question: true },
  { label: 'interactive EOF', lang: 'zh', interactive: true, desired: 1, question: true },
  { label: 'interactive other', lang: 'en', interactive: true, answer: 'y please', desired: 1, question: true },
  { label: 'non-interactive no flag', lang: 'en', desired: 1, hint: true },
  { label: 'non-interactive no flag zh', lang: 'zh', desired: 1, hint: true },
  { label: 'flag non-interactive', lang: 'en', args: [...setup, flag], desired: 2 },
  { label: 'flag interactive', lang: 'zh', interactive: true, args: [...setup, flag], desired: 2 },
]) {
  test(row.label + ' keeps its consent and schema contract', supported, async t => {
    const { f, target, consent, fence, intent, text } = await activeV9(t);
    const provider = guard(f);
    const output = run(f, { ...row, ...provider, beforeQuestion: [fence, intent] });
    messages(output, row.lang, { prompt: row.question, hint: row.hint });
    assert.equal(version(target), row.desired === 2 ? 11 : 9);
    assert.equal(readFileSync(consent, 'utf8'), text(row.desired));
    assert.equal(existsSync(intent), row.desired === 2);
    assert.equal(existsSync(fence), false);
    if (row.desired === 2) {
      const repeated = run(f, { ...row, ...provider, interactive: true, args: setup });
      messages(repeated, row.lang, { disclosure: false });
      assert.equal(readFileSync(consent, 'utf8'), text(2));
    }
    provider.assertNoPosts();
  });
}

test('keyless with the flag, dry-run and implicit setup leave v2 unrecorded', supported, async t => {
  const { f, target, consent, intent } = await activeV9(t, { v1: false });
  const provider = guard(f);
  for (const lang of ['en', 'zh']) {
    messages(run(f, { ...provider, lang, args: [...setup, flag], keyed: false, interactive: true }),
      lang, { disclosure: false, key: true });
  }
  for (const args of [[...setup, flag, '--dry-run'], ['setup']]) {
    messages(run(f, { ...provider, args, interactive: true }), 'en', { disclosure: false });
  }
  assert.equal(version(target), 9);
  assert.equal(existsSync(consent), false);
  assert.equal(existsSync(intent), false);
  provider.assertNoPosts();
});

test('cloud, non-setup, duplicate and --yes reject local option misuse', async () => {
  for (const args of [['setup', '--cloud', flag], ['status', flag], [...setup, flag, flag], [...setup, '--yes']]) {
    assert.throws(() => parseOptions(args), { key: 'local_option_invalid', code: 2 });
    assert.equal(await main(args, { write() {}, env: {} }), 2);
  }
});

test('fresh keyed prepare declined still records the exact v1 baseline', supported, async t => {
  const f = await legacyFixture(t);
  const provider = guard(f);
  messages(run(f, { ...provider, interactive: true, answer: 'n',
    beforeQuestion: [join(f.root, '.cutover.lock')] }), 'en', { prompt: true });
  const { consent, intent, text } = files(f);
  assert.equal(readFileSync(consent, 'utf8'), text(1));
  assert.equal(existsSync(intent), false);
  operator(f, confirm);
  provider.assertNoPosts();
});

test('keyed rerun completes a v9 engine switch before prompting and upgrading', supported, async t => {
  const { f, target, consent, fence, intent, text } = await activeV9(t);
  const descriptor = await readDescriptor(f.root, { allowV2: true });
  const current = descriptor.migration.targetEngineId;
  const old = 'core-local-v1-' + 'b'.repeat(64);
  descriptor.migration.targetEngineId = old;
  if (descriptor.engine?.id === current) descriptor.engine.id = old;
  Object.assign(descriptor.clients.claude.vector, { engineId: old, databasePath: target });
  await withLocalLock(f.root, () => writeDescriptor(f.root, descriptor));
  const configPath = join(f.home, '.claude.json');
  const config = readJSON(configPath);
  const entry = config.mcpServers['cairn-local'];
  entry.args[0] = entry.args[0].replace(current, old);
  entry.env = { OPENAI_API_KEY: providerFixture };
  writeFileSync(configPath, JSON.stringify(config));
  const clientState = join(f.parent, 'claude-state.json');
  const provider = guard(f);
  writeFileSync(clientState, JSON.stringify({ noMcp: true }));
  run(f, { ...provider, keyed: false, code: 1 });
  assert.deepEqual(readJSON(fence), { version: 1, from: old, to: current });
  assert.equal(version(target), 9);
  writeFileSync(clientState, '{}');
  // The old client's key is now exported for setup. Remove its custom launch
  // environment so the installer can safely replace the registration.
  delete entry.env;
  writeFileSync(configPath, JSON.stringify(config));
  messages(run(f, { ...provider, interactive: true, answer: 'y', beforeQuestion: [fence, intent] }),
    'en', { prompt: true });
  assert.equal(readJSON(join(f.root, 'installation.json')).migration.targetEngineId, current);
  assert.equal(version(target), 11);
  assert.equal(readFileSync(consent, 'utf8'), text(2));
  assert.equal(existsSync(fence), false);
  provider.assertNoPosts();
});

for (const keyed of [false, true]) {
  test((keyed ? 'keyed flagged' : 'keyless') + ' rerun resumes a recorded upgrade and starts MCP without a POST',
    supported, async t => {
      const { f, target, consent, fence, intent, text } = await activeV9(t);
      const provider = guard(f);
      const interrupted = join(f.parent, 'interrupt-upgrade.mjs');
      writeFileSync(interrupted, `
import ${JSON.stringify('file://' + provider.preload)};
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/schema/upgrade.mjs')) return result;
  const anchor = 'export async function upgradeSqliteStore({ path, backupDirectory, expectedStoreId, quiescence }) {';
  return { ...result, source: result.source.toString().replace(anchor, anchor +
    "throw Object.assign(new Error('synthetic interruption after intent'), {code: 'sqlite_upgrade_io'});") };
} });
`, { mode: 0o600 });
      run(f, { args: [...setup, flag], preload: interrupted, code: 2 });
      assert.equal(readJSON(intent).phase, 'intent');
      assert.equal(existsSync(fence), true);
      assert.equal(readFileSync(consent, 'utf8'), text(1));
      assert.equal(version(target), 9);
      const output = run(f, { ...provider, args: keyed ? [...setup, flag] : setup, keyed, interactive: true });
      messages(output, 'en', { disclosure: false });
      assert.equal(version(target), 11);
      assert.equal(readJSON(intent).phase, 'complete');
      assert.equal(existsSync(fence), false);
      assert.equal(readFileSync(consent, 'utf8'), text(1));
      await withInstalledMcp({ ...f, environment: f.env }, async tool => {
        const response = await tool('find_memory_candidates', { query: 'synthetic', intent: 'current', types: ['memory'] });
        assert.equal(response.ok, true, JSON.stringify(response));
      }, { preload: provider.preload, ...(keyed && { key: providerFixture }) });
      provider.assertNoPosts();
    });
}
