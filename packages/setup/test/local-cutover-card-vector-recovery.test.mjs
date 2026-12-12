import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { withWriteObserver } from '../../../integrations/client/private-state.mjs';
import { upgradeLocalCardVectors } from '../lib/local-card-vector-upgrade.mjs';
import { readDescriptor, vectorArguments, withLocalLock, writeDescriptor } from '../lib/local-descriptor.mjs';
import { translator } from '../lib/messages.mjs';
import { claude, confirm, installer, launch, legacyFixture, operator, prepare,
  providerFixture, readJSON, setup } from './local-cutover-fix-support.mjs';

const supported = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 180_000 };
const flag = '--agree-card-embeddings';
const uninstall = ['uninstall', '--local', '--yes'];
const reminder = {
  en: 'The upgrade finished. To turn on card embeddings, rerun setup --local --agree-card-embeddings.',
  zh: '升級已完成。要開啟卡片 embeddings，請再執行一次 setup --local --agree-card-embeddings。',
};
const foreignRefusal = {
  en: 'This SQLite upgrade is blocked by an unrecognized repair file. It is safe to remove this file only when no Cairn MCP server is running. Then rerun setup --local.',
  zh: 'SQLite 升級因無法辨識的修復檔而停止。只有在沒有任何 Cairn MCP 伺服器執行時，才可以安全刪除這個檔案。刪除後請再執行一次 setup --local。',
};

function version(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('PRAGMA user_version').get().user_version; }
  finally { db.close(); }
}

async function active(t, schema = 9) {
  const f = await legacyFixture(t);
  operator(f, prepare);
  operator(f, confirm);
  const descriptorPath = join(f.root, 'installation.json');
  const descriptor = await readDescriptor(f.root, { allowV2: true });
  const directory = join(f.root, '.cutover-' + descriptor.migration.cutover.id);
  const target = claude(f).args[2];
  const db = new DatabaseSync(target);
  try {
    db.exec('DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance');
    if (schema === 9) db.exec('DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9');
    else db.exec('PRAGMA user_version = 10');
  } finally { db.close(); }
  assert.equal(version(target), schema);
  const consent = join(directory, 'provider-consent.json');
  const consentV1 = JSON.stringify({ version: 1, owner: descriptor.ownerId, project: descriptor.projectId,
    profile: 'openai-baseline-v1' }) + '\n';
  writeFileSync(consent, consentV1, { mode: 0o600 });
  return { f, descriptor, descriptorPath, target, consent, consentV1,
    fence: join(directory, 'repair.json'), journal: join(directory, 'sqlite-v9-to-v10.json') };
}

function directUpgrade({ f, descriptor }) {
  return withLocalLock(f.root, () => upgradeLocalCardVectors(f.root, descriptor,
    { write: { literal() {} }, t: translator('en') }));
}

function countPosts(f) {
  const trace = join(f.parent, 'provider-posts');
  const preload = join(f.parent, 'count-provider.mjs');
  writeFileSync(preload, `
import { appendFileSync } from 'node:fs';
globalThis.fetch = () => {
  appendFileSync(${JSON.stringify(trace)}, 'unexpected POST\\n');
  return Response.error();
};
`, { mode: 0o600 });
  return { preload, assertNone: () => assert.equal(existsSync(trace), false) };
}

test('reattach finishes a pending engine switch before asking for keyed consent', supported, async t => {
  const { f, descriptor, descriptorPath, target, consent, consentV1, fence, journal } = await active(t);
  const expectedEngine = descriptor.migration.targetEngineId;
  const old = 'core-local-v1-' + 'b'.repeat(64);
  descriptor.migration.targetEngineId = old;
  if (descriptor.engine?.id === expectedEngine) descriptor.engine.id = old;
  Object.assign(descriptor.clients.claude.vector, { engineId: old, databasePath: target });
  await withLocalLock(f.root, () => writeDescriptor(f.root, descriptor));
  const configPath = join(f.home, '.claude.json');
  const config = readJSON(configPath);
  const entry = config.mcpServers['cairn-local'];
  entry.args = vectorArguments(f.root, descriptor.clients.claude.vector);
  writeFileSync(configPath, JSON.stringify(config));
  const clientState = join(f.parent, 'claude-state.json');
  const provider = countPosts(f);

  // 1. Repair needs manual registration and leaves the switch pending.
  writeFileSync(clientState, JSON.stringify({ noMcp: true }));
  operator(f, setup, { code: 1 });
  assert.deepEqual(readJSON(fence), { version: 1, from: old, to: expectedEngine });

  // 2. Uninstall keeps that fence and the store.
  writeFileSync(clientState, '{}');
  operator(f, uninstall);
  assert.equal(readJSON(descriptorPath).state, 'uninstalled');
  assert.equal(existsSync(fence), true);

  // 3. Reattach publishes the switch before presenting agreement.
  const runner = join(f.parent, 'setup-interactive.mjs');
  const entrypoint = new URL('../lib/setup.mjs', import.meta.url).href;
  writeFileSync(runner, `
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { main } from ${JSON.stringify(entrypoint)};
process.exitCode = await main(process.argv.slice(2), {
  interactive: true,
  async prompt(question) {
    if (question !== 'Agree? (y/N) ') return 'y';
    for (const path of ${JSON.stringify([fence, journal, join(f.root, '.setup.lock')])}) {
      assert.equal(existsSync(path), false, 'Held during agreement: ' + path);
    }
    const descriptor = JSON.parse(readFileSync(${JSON.stringify(descriptorPath)}, 'utf8'));
    assert.equal(descriptor.state, 'installed');
    assert.equal(descriptor.migration.targetEngineId, ${JSON.stringify(expectedEngine)});
    assert.equal(descriptor.clients.claude.vector.engineId, ${JSON.stringify(expectedEngine)});
    console.log('AGREEMENT QUESTION');
    return 'n';
  }
});
`, { mode: 0o600 });
  const result = launch(f, runner, [...setup, '--client', 'claude', '--lang', 'en'],
    { env: { OPENAI_API_KEY: providerFixture }, preload: provider.preload });
  const output = result.stdout + result.stderr;
  assert.doesNotMatch(output, /Detach and purge|memories are still on this computer/u);
  assert.equal(result.status, 0, output);
  assert.equal(result.stdout.split('\n').filter(line => line === 'AGREEMENT QUESTION').length, 1);
  assert.equal(readJSON(descriptorPath).migration.targetEngineId, expectedEngine);
  assert.equal(existsSync(fence), false);
  assert.equal(version(target), 9);
  assert.equal(readFileSync(consent, 'utf8'), consentV1);
  provider.assertNone();
});

for (const schema of [9, 10]) {
  for (const lang of ['en', 'zh']) {
    test(`foreign SQLite v${schema} fence refuses setup in ${lang} and keeps the file`, supported, async t => {
      const { f, target, descriptor, fence, journal, consent, consentV1 } = await active(t, schema);
      const foreign = JSON.stringify({ version: 1, activation: descriptor.migration.cutover.attemptId,
        storeId: descriptor.migration.cutover.source.storeId, target: '0:0', operation: 'sqlite-v9-to-v10' }) + '\n';
      writeFileSync(fence, foreign, { mode: 0o600 });
      const result = launch(f, installer, [...setup, '--lang', lang]);
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.ok(result.stdout.includes(foreignRefusal[lang] + '\n' + fence + '\n'), result.stdout);
      assert.equal(readFileSync(fence, 'utf8'), foreign);
      assert.equal(existsSync(journal), false);
      assert.equal(readFileSync(consent, 'utf8'), consentV1);
      assert.equal(version(target), schema);
    });
  }
}

test('keyless setup clears its own pre-intent fence without upgrading v9', supported, async t => {
  const fixture = await active(t);
  const { f, target, fence, journal, consent, consentV1 } = fixture;
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (to === journal) throw new Error('synthetic interruption before journal publication');
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(directUpgrade(fixture), { key: 'local_sqlite_upgrade_io', code: 2 });
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(fence), true);
  assert.equal(existsSync(journal), false);
  operator(f, setup);
  assert.equal(existsSync(fence), false);
  assert.equal(existsSync(journal), false);
  assert.equal(version(target), 9);
  assert.equal(readFileSync(consent, 'utf8'), consentV1);
});

for (const lang of ['en', 'zh']) {
  test(`a keyed flagged rerun prints one agreement reminder in ${lang} after resuming an upgrade`, supported, async t => {
    const fixture = await active(t);
    const { f, target, fence, journal, consent, consentV1 } = fixture;
    const provider = countPosts(f);
    await assert.rejects(withWriteObserver(({ path }) => {
      if (path === journal) throw new Error('synthetic interruption after journal publication');
    }, () => directUpgrade(fixture)), { key: 'local_sqlite_upgrade_io', code: 2 });
    assert.equal(readJSON(journal).phase, 'intent');
    if (lang === 'zh') operator(f, uninstall);
    const result = launch(f, installer, [...setup, flag, '--lang', lang],
      { env: { OPENAI_API_KEY: providerFixture }, preload: provider.preload });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout.split('\n').filter(line => line === reminder[lang]).length, 1, result.stdout);
    assert.equal(readJSON(journal).phase, 'complete');
    assert.equal(existsSync(fence), false);
    assert.equal(version(target), 11);
    assert.equal(readFileSync(consent, 'utf8'), consentV1);
    provider.assertNone();
  });
}
