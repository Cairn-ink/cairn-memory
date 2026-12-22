import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync,
  writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runLocalCutover } from '../lib/local-cutover.mjs';
import { readBundledCoreLocal } from '../lib/local-engine.mjs';
import { main } from '../lib/setup.mjs';
import { claude, confirm, legacyFixture, operator, providerFixture, readJSON, setup } from './local-cutover-fix-support.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const key = { OPENAI_API_KEY: providerFixture };
const flag = '--withdraw-card-embeddings';
const withdraw = [...setup, flag];
const absent = 'No card-embedding consent is recorded.';
const deleted = 'Cairn no longer sends text from this store to OpenAI.';
const inFlight = 'A request Cairn had already started sending when you ran this command may still finish.';
const pendingDeleted = 'Card-embedding consent deleted. After you confirm the upgrade, Cairn will not send text from this store to OpenAI.';
const pendingEngine = "Until then, your tools still use the previous engine, which ignores this setting: while your tools can see OPENAI_API_KEY, it sends memories and search text to OpenAI. The same applies if you run local-cutover --abort. To stop these requests, remove OPENAI_API_KEY from your tools' environment and restart them.";
const unsafeConsent = "Cairn could not safely remove the card-embedding consent record.";
const failureGuidance = "The record may still be in place. To stop requests, remove OPENAI_API_KEY from your tools' environment and restart them.";
const purge = ['uninstall', '--local', '--yes', '--purge-config'];
const message = output => output.replace(/\s+/gu, ' ').trim();

function snapshot(f, omitted) {
  const entries = {};
  const walk = path => {
    if (path === omitted) return;
    const info = lstatSync(path);
    const value = [info.mode, info.ino];
    if (info.isSymbolicLink()) value.push(readlinkSync(path));
    else if (!info.isDirectory()) value.push(createHash('sha256').update(readFileSync(path)).digest('hex'));
    entries[path] = value;
    if (info.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
  };
  for (const path of [f.root, f.database, claude(f).args[2], join(f.home, '.claude.json')]) walk(path);
  return entries;
}

async function upgrade(t, { pending = false } = {}) {
  const f = await legacyFixture(t);
  operator(f, [...setup, '--agree-card-embeddings'], { env: key });
  const record = join(f.root, 'installation.json');
  const descriptor = readJSON(record);
  const consent = join(f.root, '.cutover-' + descriptor.migration.cutover.id, 'provider-consent.json');
  assert.equal(readJSON(consent).version, 2);
  if (!pending) operator(f, confirm);
  return { f, record, consent };
}

test('1 and 7: withdraw after confirmation, then report absent on repeat', supported, async t => {
  const { f, consent } = await upgrade(t);
  const before = snapshot(f, consent);
  const output = message(operator(f, withdraw, { env: key }));
  assert.ok(output.includes(deleted), output);
  assert.ok(output.includes(inFlight), output);
  assert.ok(!output.includes(pendingEngine), output);
  assert.ok(!output.includes('local-cutover --abort'), output);
  assert.match(output, /While OPENAI_API_KEY is set, the next setup --local asks again, and even pressing Enter records consent for memory text\./u);
  assert.match(output, /remove OPENAI_API_KEY from your tools' environment and restart them\./u);
  assert.equal(existsSync(consent), false);
  assert.deepEqual(snapshot(f), before);
  assert.ok(operator(f, withdraw).includes(absent));
  assert.deepEqual(snapshot(f), before);
});

test('2: withdraw while confirmation is pending and confirm successfully', supported, async t => {
  const { f, consent } = await upgrade(t, { pending: true });
  const before = snapshot(f);
  const refusal = message(operator(f, purge, { code: 2 }));
  assert.match(refusal, /npx @cairn-ink\/memory setup --local --withdraw-card-embeddings/u);
  assert.doesNotMatch(refusal, /\bissues?\b/iu);
  assert.deepEqual(snapshot(f), before);
  delete before[consent];
  const record = readFileSync(consent);
  for (const env of [{}, key]) {
    const output = message(operator(f, withdraw, { env }));
    assert.ok(output.includes(pendingDeleted), output);
    assert.ok(output.includes(pendingEngine), output);
    assert.ok(!output.includes(deleted), output);
    assert.ok(!output.includes(inFlight), output);
    assert.equal(output.includes('the next setup --local asks again'), env === key, output);
    assert.deepEqual(snapshot(f), before);
    if (env !== key) writeFileSync(consent, record, { mode: 0o600 });
  }
  assert.match(operator(f, confirm), /Local cutover active/u);
  assert.equal(existsSync(consent), false);
});

for (const [phase, point] of [['staging', 'activation-staging'], ['exchanging', 'activation-retirement-planned']]) {
  test(`2: withdraw after confirmation is interrupted in ${phase}`, supported, async t => {
    const { f, consent } = await upgrade(t, { pending: true });
    const legacyRegistration = claude(f);
    const context = {
      inspection: f.inspection,
      runClaude: args => spawnSync(join(f.env.PATH, 'claude'), args, { env: f.env, encoding: 'utf8' }),
      write: Object.assign(() => {}, { literal() {} }),
      t: key => key,
    };
    await assert.rejects(runLocalCutover({ root: f.root, manifest: await readBundledCoreLocal(),
      action: 'confirm-activation', env: f.env, context,
      onCheckpoint(state) { if (state === point) throw Object.assign(new Error(point), { code: point }); },
    }), { params: { code: point } });
    assert.equal(readJSON(join(dirname(consent), 'activation.json')).phase, phase);
    if (phase === 'staging') assert.deepEqual(claude(f), legacyRegistration);

    const output = message(operator(f, withdraw, { env: key }));
    assert.equal(existsSync(consent), false);
    assert.ok(output.includes(pendingDeleted), output);
    assert.ok(output.includes(pendingEngine), output);
    assert.ok(!output.includes(deleted), output);
    assert.ok(!output.includes(inFlight), output);
  });
}

test('3: a legacy store with no cutover folder reports absent, with or without a descriptor', supported, async t => {
  const f = await legacyFixture(t);
  assert.equal(readdirSync(f.root).some(name => name.startsWith('.cutover-')), false);
  const before = snapshot(f);
  assert.ok(operator(f, withdraw).includes(absent));
  assert.deepEqual(snapshot(f), before);
  const record = join(f.root, 'installation.json');
  unlinkSync(record);
  delete before[record];
  assert.ok(operator(f, withdraw).includes(absent));
  assert.deepEqual(snapshot(f), before);
});

test('3: cannot confirm withdrawal when a retained cutover has no readable descriptor', supported, async t => {
  const { f, record, consent } = await upgrade(t);
  const original = readFileSync(record);
  try {
    unlinkSync(record);
    for (const kind of ['missing', 'malformed']) {
      if (kind === 'malformed') writeFileSync(record, '{', { mode: 0o600 });
      const before = snapshot(f);
      const output = message(operator(f, withdraw, { code: 2 }));
      assert.match(output, /cannot confirm.*repair.*first/iu);
      assert.ok(!output.includes(absent));
      assert.deepEqual(snapshot(f), before);
      assert.equal(readJSON(consent).version, 2);
    }
  } finally { writeFileSync(record, original, { mode: 0o600 }); }
});

test('3: a readable legacy descriptor cannot confirm withdrawal with a retained cutover folder', supported, async t => {
  const f = await legacyFixture(t);
  const record = join(f.root, 'installation.json');
  assert.equal(readJSON(record).migration?.cutover, undefined);
  const maintenance = join(f.root, '.cutover-237e03cb-cc0e-43af-8486-c3d941f66921');
  mkdirSync(maintenance, { mode: 0o700 });
  writeFileSync(join(maintenance, 'provider-consent.json'), '{"version":2}\n', { mode: 0o600 });
  const before = snapshot(f);
  const output = message(operator(f, withdraw, { code: 2 }));
  assert.match(output, /cannot confirm.*repair.*first/iu);
  assert.ok(!output.includes(absent));
  assert.deepEqual(snapshot(f), before);
});

test('4: withdrawal unlinks consent before syncing the maintenance directory', supported, async t => {
  const { f, consent } = await upgrade(t);
  const trace = join(f.parent, 'withdraw-fs-trace');
  const preload = join(f.parent, 'withdraw-fs-observer.mjs');
  writeFileSync(preload, `
import { appendFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const record = event => appendFileSync(${JSON.stringify(trace)}, event + '\\n');
const { open, unlink } = fs;
fs.unlink = async (path, ...args) => {
  await unlink(path, ...args);
  if (path === ${JSON.stringify(consent)}) record('unlink');
};
fs.open = async (path, ...args) => {
  const handle = await open(path, ...args);
  if (path === ${JSON.stringify(dirname(consent))}) {
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { await sync(); record('sync'); };
  }
  return handle;
};
syncBuiltinESMExports();
`, { mode: 0o600 });
  operator(f, withdraw, { preload });
  assert.equal(readFileSync(trace, 'utf8'), 'unlink\nsync\n');
});

test('4: malformed or wrong-owner consent is removed without opening it', supported, async t => {
  const { f, consent } = await upgrade(t);
  const original = readJSON(consent);
  const before = snapshot(f, consent);
  const preload = join(f.parent, 'consent-must-not-open.mjs');
  writeFileSync(preload, `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.open;
fs.open = (path, ...args) => {
  if (path === ${JSON.stringify(consent)}) throw new Error('consent contents must not be opened');
  return open(path, ...args);
};
syncBuiltinESMExports();
globalThis.fetch = () => { throw new Error('withdrawal must not request a provider'); };
`, { mode: 0o600 });
  for (const content of ['{', JSON.stringify({ ...original, owner: 'different-owner' }) + '\n']) {
    writeFileSync(consent, content, { mode: 0o600 });
    assert.ok(message(operator(f, withdraw, { preload })).includes(deleted));
    assert.equal(existsSync(consent), false);
    assert.deepEqual(snapshot(f), before);
  }
});

for (const kind of ['symlink', 'directory']) {
  test(`5: a ${kind} consent leaf is refused without changing files`, supported, async t => {
    const { f, consent } = await upgrade(t);
    const outside = join(f.parent, 'outside');
    writeFileSync(outside, 'unrelated text', { mode: 0o600 });
    unlinkSync(consent);
    if (kind === 'symlink') symlinkSync(outside, consent);
    else mkdirSync(consent, { mode: 0o700 });
    const before = snapshot(f);
    const output = message(operator(f, withdraw, { code: 2 }));
    assert.ok(output.includes(unsafeConsent), output);
    assert.ok(output.includes(failureGuidance), output);
    assert.ok(!output.includes(absent), output);
    assert.match(operator(f, purge, { code: 2 }), /Open an issue/u);
    assert.deepEqual(snapshot(f), before);
    assert.equal(readFileSync(outside, 'utf8'), 'unrelated text');
  });
}

test('8: incompatible flags and actions are refused before any change', supported, async t => {
  const { f } = await upgrade(t);
  const before = snapshot(f);
  for (const args of [
    [...withdraw, '--agree-card-embeddings'], [...withdraw, '--client', 'claude'],
    [...withdraw, '--dry-run'], [...withdraw, '--no-capture'], [...withdraw, '--local-capture', 'off'],
    [...withdraw, flag], ['setup', flag], ['setup', '--cloud', flag], ['status', flag],
    ['uninstall', '--local', flag], ['local-cutover', '--confirm', flag],
  ]) {
    assert.match(operator(f, args, { code: 2 }), /This option is not available for the current local memory setup/u, args.join(' '));
    assert.deepEqual(snapshot(f), before);
  }
});

test('9: setup with the key and Enter records v1 again', supported, async t => {
  const { f, consent } = await upgrade(t);
  operator(f, withdraw, { env: key });
  assert.equal(existsSync(consent), false);
  const previousPath = process.env.PATH;
  process.env.PATH = f.env.PATH;
  const prompts = [], lines = [];
  try {
    const code = await main([...setup, '--lang', 'en'], {
      env: { ...f.env, ...key }, inspection: f.inspection, interactive: true, write: line => lines.push(line),
      prompt: async question => { prompts.push(question); return ''; },
    });
    assert.equal(code, 0, lines.join('\n'));
  } finally { process.env.PATH = previousPath; }
  assert.equal(prompts.length, 1);
  assert.match(message(prompts[0]), /\(y\/N\)/u);
  assert.equal(readJSON(consent).version, 1);
});

test('unconfirmed upgraded purge preserves consent and unsafe engine paths block confirmed purge', supported, async t => {
  const { f } = await upgrade(t);
  const before = snapshot(f);
  const output = message(operator(f, purge.filter(arg => arg !== '--yes'), { code: 2 }));
  assert.doesNotMatch(output, /--withdraw-card-embeddings/u);
  assert.doesNotMatch(output, /\bissues?\b/iu);
  assert.deepEqual(snapshot(f), before);
  mkdirSync(join(f.root, 'engine', 'unsafe-fixture-directory'), { mode: 0o755 });
  const unsafe = snapshot(f);
  operator(f, withdraw, { code: 2 });
  assert.match(operator(f, purge, { code: 2 }), /Open an issue/u);
  assert.deepEqual(snapshot(f), unsafe);
});

for (const [kind, pid, diagnostic] of [
  ['stale', 2147483647, /A stopped setup left a lock file/u],
  ['live', process.pid, /Wait for it to finish/u],
]) {
  test(`confirmed upgraded purge keeps the recovery refusal with a ${kind} setup lock`, supported, async t => {
    const { f } = await upgrade(t);
    writeFileSync(join(f.root, '.setup.lock'), JSON.stringify({ pid, child: null }), { mode: 0o600 });
    const before = snapshot(f);
    assert.match(message(operator(f, withdraw, { code: 2 })), diagnostic);
    const output = message(operator(f, purge, { code: 2 }));
    assert.match(output, /Open an issue/u);
    assert.ok(!output.includes(flag), output);
    assert.deepEqual(snapshot(f), before);
  });
}
