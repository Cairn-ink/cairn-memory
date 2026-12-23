import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { captureSettings, finishCaptureSetup } from '../lib/local-capture.mjs';
import { beginOperation, readDescriptor, recordClient, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { translator } from '../lib/messages.mjs';
import { engineCacheComplete, skipMissingEngineCache } from './engine-cache.mjs';
import { assertFixtureClients, fixtureBinaryGuard } from './fixture-clients.mjs';
import { confirm, legacyFixture, linux, operator, setup } from './local-cutover-fix-support.mjs';

const verifiedLine = 'Local cutover verified. Confirm to switch clients and remove the legacy store and migration backup.';
const nextSteps = [
  verifiedLine,
  'npx @cairn-ink/memory local-cutover --confirm',
  'You can go back before confirming with this command.',
  'npx @cairn-ink/memory local-cutover --abort',
];

function assertVerifiedSteps(output) {
  const lines = output.split('\n');
  const start = lines.indexOf(verifiedLine);
  assert.notEqual(start, -1, output);
  assert.deepEqual(lines.slice(start, start + nextSteps.length), nextSteps);
}

test('local cutover command hints follow the verified line', linux, async t => {
  const fixture = await legacyFixture(t);
  const prepared = operator(fixture, setup, { code: 0 });
  await t.test('setup --local reaches verified', () => assertVerifiedSteps(prepared));
  await t.test('setup --local reports an already verified cutover', () => {
    assertVerifiedSteps(operator(fixture, setup, { code: 0 }));
  });
  await t.test('status reports verified', () => {
    assertVerifiedSteps(operator(fixture, ['status'], { code: 0 }));
  });
  await t.test('status reports active without either command', () => {
    operator(fixture, confirm, { code: 0 });
    const lines = operator(fixture, ['status'], { code: 0 }).split('\n');
    assert.ok(lines.includes('Local cutover active. Restart your MCP clients.'));
    assert.ok(!lines.includes(nextSteps[1]));
    assert.ok(!lines.includes(nextSteps[3]));
  });
});

const disclosures = [
  'The installed local engine uses a key from the MCP server’s environment. Saved conversations go to OpenAI only with --raw-semantic or an explicit --context-embedder configuration. The --no-context-semantic option turns off embeddings only. With a key, recall and other model features can still send memory text to OpenAI.',
  'After you confirm the cutover, the upgraded local engine sends memory text to OpenAI for embeddings when saving or correcting memories. Semantic recall sends the recall query for embeddings. These requests require recorded consent and an OpenAI key in the Cairn MCP server’s environment. Conversation capture builds Cards locally. No saved conversation text is sent for extraction. Keyless installs send nothing to OpenAI. Run setup --local with OPENAI_API_KEY to record consent. If you add the key later, run setup --local again with the key to enable embeddings. Semantic search costs up to an estimated US$1 per day per running Cairn server.',
];

async function claudeOnlyFixture(t) {
  const cache = process.env.CAIRN_SETUP_NPM_CACHE;
  if (!engineCacheComplete(cache)) {
    skipMissingEngineCache(t, 'Fresh local setup requires a primed offline CAIRN_SETUP_NPM_CACHE.');
    return;
  }
  const { path: parent } = createTestWorkspace(t, { prefix: 'local-setup-next-step-' });
  const home = join(parent, 'home'), bin = join(parent, 'bin');
  await mkdir(home, { mode: 0o700 });
  await mkdir(bin);
  const state = join(parent, 'claude.json'), calls = join(parent, 'claude-calls.jsonl');
  await writeFile(state, '{}');
  await writeFile(join(bin, 'claude'), `#!${process.execPath}\n${fixtureBinaryGuard(parent)}
process.env.FAKE_STATE = ${JSON.stringify(state)};
process.env.FAKE_CALLS = ${JSON.stringify(calls)};
${await readFile(new URL('./fake-claude.mjs', import.meta.url), 'utf8')}`, { mode: 0o755 });
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), PATH: bin, TMPDIR: parent,
    CAIRN_SETUP_NPM_CACHE: cache, CAIRN_SETUP_NPM_OFFLINE: '1' };
  assert.deepEqual(Object.keys(assertFixtureClients(env, parent)), ['claude']);
  return { env, parent, home };
}

test('fresh local setup with only Claude Code', linux, async t => {
  const fixture = await claudeOnlyFixture(t);
  if (!fixture) return;
  const { parent } = fixture;
  const harness = join(parent, 'setup.mjs');
  await writeFile(harness, `import { main } from ${JSON.stringify(new URL('../lib/setup.mjs', import.meta.url).href)};
const answers = ['1', 'yes'];
process.exitCode = await main(process.argv.slice(2), {
  interactive: true,
  prompt: async question => {
    console.log(question.trimEnd());
    if (!answers.length) throw new Error('Unexpected setup prompt');
    return answers.shift();
  },
});`);
  const output = operator(fixture, ['setup'], { entry: harness, code: 0 });
  await t.test('each OpenAI disclosure appears once before the client question', () => {
    const flat = output.replace(/\s+/gu, ' ');
    const question = output.split('\n').indexOf('? Connect Claude Code? (Y/n)');
    assert.notEqual(question, -1, output);
    const beforeQuestion = output.split('\n').slice(0, question).join(' ').replace(/\s+/gu, ' ');
    const fresh = [disclosures[0], disclosures[1].replace(
      'After you confirm the cutover, the upgraded local engine', 'After the upgrade, the local engine')];
    for (const paragraph of fresh) assert.ok(beforeQuestion.includes(paragraph), paragraph);
    assert.ok(beforeQuestion.indexOf(fresh[0]) < beforeQuestion.indexOf(fresh[1]));
    assert.deepEqual(fresh.map(paragraph => flat.split(paragraph).length - 1), [1, 1]);
  });
  await t.test('a fresh setup closes with a restart on the current engine', () => {
    assert.deepEqual(output.split('\n').filter(line => line.startsWith('Next: ')), []);
    assert.equal(output.trimEnd().split('\n').at(-1),
      'Local memory is ready on the current local engine. Restart your MCP clients.');
  });
  await t.test('repeat setup still asks to reopen Claude Code alone', () => {
    const repeat = operator(fixture, ['setup'], { code: 0 });
    assert.deepEqual(repeat.split('\n').filter(line => line.startsWith('Next: reopen ')), [
      'Next: reopen Claude Code.',
    ]);
  });
});

test('Claude-only setup resumes after a durable registration checkpoint with capture off', linux, async t => {
  const fixture = await claudeOnlyFixture(t);
  if (!fixture) return;
  const { home } = fixture;
  const root = join(home, '.cairn-memory');
  operator(fixture, ['setup', '--local', '--client', 'claude', '--no-capture'], { code: 0 });
  const descriptor = await readDescriptor(root);
  const vector = descriptor.clients.claude.vector;
  beginOperation(descriptor, 'setup', ['claude'], { claude: home }, vector);
  recordClient(descriptor, 'claude', vector);
  await withLocalLock(root, () => writeDescriptor(root, descriptor));
  assert.equal((await readDescriptor(root)).operation.checkpoints.claude.state, 'done');
  assert.equal((await captureSettings(root)).clients.claude.enabled, false);
  await assert.rejects(readFile(join(root, 'capture', 'claude', 'installation.json')), { code: 'ENOENT' });

  const resumed = operator(fixture, ['setup'], { code: 0 });
  assert.equal((await readDescriptor(root)).operation, null);
  assert.deepEqual(resumed.trimEnd().split('\n').slice(-2), [
    '✓ Local memory setup complete.',
    'Next: reopen Claude Code.',
  ]);
});

test('reopen guidance includes clients from capture outcomes and registration progress', () => {
  const output = [], t = translator('en');
  const code = finishCaptureSetup([{ client: 'claude', requested: true, state: 'off', reason: 'unsafe_path' }], {
    progress: { local_codex: true }, write: line => output.push(line), t,
  });
  assert.equal(code, 2);
  assert.deepEqual(output, [
    'Next: reopen Claude Code and Codex.',
    t('local_capture_setup_off', { client: 'Claude Code', reason: 'unsafe_path' }),
  ]);
});
