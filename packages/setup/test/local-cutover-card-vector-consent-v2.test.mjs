import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { verifySqliteUpgradeBackup } from '../../adapter-sqlite/src/schema/upgrade.mjs';
import { claude, confirm, installer, launch, legacyFixture, operator, prepare,
  providerFixture, readJSON, setup } from './local-cutover-fix-support.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 120_000 };
const env = { OPENAI_API_KEY: providerFixture };
const sentences = {
  en: 'If you agree, Cairn may send card text and the queries you enter in find_memory_candidates and read_memory_context to OpenAI to create embeddings.',
  zh: '如果你同意，Cairn 會將卡片文字，以及你在 find_memory_candidates 和 read_memory_context 輸入的查詢，傳給 OpenAI 產生 embeddings。',
};
const version = path => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('PRAGMA user_version').get().user_version; }
  finally { db.close(); }
};

function records(f) {
  const descriptor = readJSON(join(f.root, 'installation.json'));
  const cutover = descriptor.migration.cutover;
  const maintenance = join(f.root, '.cutover-' + cutover.id);
  const consent = join(maintenance, 'provider-consent.json');
  const receipt = join(maintenance, 'sqlite-v9-to-v10.json');
  const fence = join(maintenance, 'repair.json');
  const text = version => JSON.stringify({ version, owner: descriptor.ownerId, project: descriptor.projectId,
    profile: 'openai-baseline-v' + version }) + '\n';
  return { consent, receipt, fence, text, cutover, maintenance };
}

async function activeV9(t, { v1 = true } = {}) {
  const f = await legacyFixture(t);
  operator(f, prepare);
  operator(f, confirm);
  const target = claude(f).args[2];
  const db = new DatabaseSync(target);
  try { db.exec('DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance; DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9'); }
  finally { db.close(); }
  const paths = records(f);
  if (v1) writeFileSync(paths.consent, paths.text(1), { mode: 0o600 });
  return { f, target, ...paths };
}

for (const lang of ['en', 'zh']) {
  test('explicit keyed setup discloses v2 in ' + lang + ' and commits v11 before replacing v1', supported, async t => {
    const { f, target, consent, receipt, fence, text, cutover, maintenance } = await activeV9(t);
    if (lang === 'zh') {
      // An interrupted attempt left the setup-owned fence. The same explicit command must resume.
      const { target: identity } = readJSON(join(maintenance, 'activation.json'));
      writeFileSync(fence, JSON.stringify({ version: 1, activation: cutover.attemptId, storeId: cutover.source.storeId,
        target: identity, operation: 'sqlite-v9-to-v10' }) + '\n', { mode: 0o600 });
    }
    const preload = join(f.parent, 'consent-publication-check.mjs');
    writeFileSync(preload, `
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
const rename = fs.rename;
fs.rename = async (from, to) => {
  if (to === ${JSON.stringify(consent)}) {
    const db = new DatabaseSync(${JSON.stringify(target)}, { readOnly: true });
    try { assert.equal(db.prepare('PRAGMA user_version').get().user_version, 11); }
    finally { db.close(); }
    assert.equal(JSON.parse(readFileSync(${JSON.stringify(receipt)})).phase, 'complete');
    assert.equal(readFileSync(to, 'utf8'), ${JSON.stringify(text(1))});
  }
  return rename(from, to);
};
syncBuiltinESMExports();
globalThis.fetch = () => { throw Error('setup must not POST'); };
`, { mode: 0o600 });
    const result = launch(f, installer, [...setup, '--lang', lang, '--agree-card-embeddings'], { env, preload });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const disclosure = result.stdout.replace(/\s+/gu, ' ');
    assert.equal(disclosure.split(sentences[lang]).length, 2);
    assert.equal(readFileSync(consent, 'utf8'), text(2));
    assert.equal(version(target), 11);
    assert.equal(existsSync(fence), false);
    const { backupDirectory } = readJSON(receipt);
    assert.ok(result.stdout.includes(backupDirectory));
    assert.equal(verifySqliteUpgradeBackup({ backupDirectory, expectedStoreId: cutover.source.storeId }).from, 9);
    const repeated = launch(f, installer, [...setup, '--lang', lang, '--agree-card-embeddings'], { env, preload });
    assert.equal(repeated.status, 0, repeated.stdout + repeated.stderr);
    assert.ok(!repeated.stdout.replace(/\s+/gu, ' ').includes(sentences[lang]));
    assert.ok(!repeated.stdout.includes(backupDirectory));
    if (lang === 'en') {
      // Retry after the schema and its receipt committed, with consent still v1.
      writeFileSync(consent, text(1));
      const resumed = launch(f, installer, [...setup, '--lang', lang, '--agree-card-embeddings'], { env, preload });
      assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
      assert.equal(readFileSync(consent, 'utf8'), text(2));
      assert.ok(!resumed.stdout.includes(backupDirectory));
    }
  });
}

test('keyless reruns keep v1 and its v9 store', supported, async t => {
  const { f, target, consent, receipt, text } = await activeV9(t);
  operator(f, setup);
  assert.equal(readFileSync(consent, 'utf8'), text(1));
  assert.equal(version(target), 9);
  assert.equal(existsSync(receipt), false);
});

for (const [label, args, extras] of [
  ['keyless', setup, {}],
  ['dry run', [...setup, '--dry-run'], env],
  ['implicit', ['setup'], env],
  ['client key only', setup, { CAIRN_CONTEXT_SEMANTIC_OPENAI_API_KEY: providerFixture }],
]) {
  test(label + ' does not record consent or upgrade', supported, async t => {
    const { f, target, consent, receipt } = await activeV9(t, { v1: false });
    const output = operator(f, args, { env: extras });
    assert.ok(!output.replace(/\s+/gu, ' ').includes(sentences.en));
    assert.equal(existsSync(consent), false);
    assert.equal(existsSync(receipt), false);
    assert.equal(version(target), 9);
  });
}

test('fresh keyed prepare records canonical v2 and confirm activates a v11 target', supported, async t => {
  const f = await legacyFixture(t);
  const output = operator(f, [...setup, '--agree-card-embeddings'], { env });
  assert.ok(output.replace(/\s+/gu, ' ').includes(sentences.en));
  const { consent, text, receipt } = records(f);
  assert.equal(readFileSync(consent, 'utf8'), text(2));
  operator(f, confirm);
  assert.equal(version(claude(f).args[2]), 11);
  assert.equal(existsSync(receipt), false);
});

test('reattach upgrades v9 and records v2, and last-client purge keeps the backup', supported, async t => {
  const { f, target, consent, receipt, text } = await activeV9(t);
  operator(f, ['uninstall', '--local', '--yes']);
  assert.equal(readFileSync(consent, 'utf8'), text(1));
  assert.equal(version(target), 9);
  assert.ok(operator(f, [...setup, '--agree-card-embeddings'], { env }).replace(/\s+/gu, ' ').includes(sentences.en));
  assert.equal(readFileSync(consent, 'utf8'), text(2));
  assert.equal(version(target), 11);
  const { backupDirectory } = readJSON(receipt);
  const refused = operator(f, ['uninstall', '--local', '--yes', '--purge-config'], { code: 2 });
  assert.doesNotMatch(refused, /purge/u);
  assert.equal(readFileSync(consent, 'utf8'), text(2));
  assert.equal(version(target), 11);
  assert.equal(version(join(backupDirectory, 'store.sqlite')), 9);
});
